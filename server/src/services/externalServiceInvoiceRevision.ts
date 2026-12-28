import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { todayYmd } from '../utils/businessDate.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { insertAuditLog } from './auditLogService.js';
import { insertBalancedJournal, reverseJournalBySource } from './glPostingService.js';
import { ensureCompanyInvoiceGlAccounts, getGlAccountIdByKey, GL_KEYS } from './glCoaService.js';
import { ensureCompanyExternalJobCoa } from './glCoaService.js';
import { applyCostLoads, assertSupplierInvoiceNoFree, computeInvoiceAdjust, planCostLoads, type LoadPlan, type SoldCostPolicy } from './externalMfgService.js';
import { insertScopedAddedBillingLine, loadDocumentJobAndRolls, serviceScopeSchema } from './externalBillingAddService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

/**
 * تعديل فاتورة مصنعية معتمدة مع بقاء رقمها وتاريخها وارتباطاتها: الفاتورة تُحدَّث بقيمتها الحالية، والفرق يُرحَّل بقيد تسوية
 * (EXTERNAL_JOB_FEE_ADJUSTMENT بتاريخ يوم التعديل، معرّف مصدره = سجل التعديل) دون حذف أو عكس القيد الأصلي.
 * الفرق على تكلفة الأتواب يُوزَّع بنسبة التحميل الأصلي: حصة المتبقي بالمخزون تُعدَّل على تكلفة وحدة التوب وحساب المخزون،
 * وحصة المباع تُرحَّل لتسوية تكلفة المبيعات (لا تعديل لفواتير البيع)، وما لا يُحمَّل (لا تكلفة أساس/لا سعر صرف/بلا أتواب) لمصروف الأجرة.
 * لا تغيير للأتواب ولا الباركودات ولا مستندات الاستلام ولا كميات المخزون.
 */
const UNITS = ['METER', 'KG', 'ROLL', 'FIXED'] as const;
type Unit = (typeof UNITS)[number];
const CAP_STATUSES = ['AVAILABLE', 'RESERVED', 'DAMAGED'];
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const round2 = (n: number) => Math.round((n + Number.EPSILON * Math.sign(n)) * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const uuid = z.string().uuid();
const adjustS = z.object({ type: z.enum(['FIXED', 'PERCENT']), value: z.coerce.number().min(0).max(1e9) });

const lineEditS = z.object({
  kind: z.enum(['BILLING', 'DIRECT', 'EXTRA']), id: uuid,
  unitPrice: z.coerce.number().min(0).max(1e9).optional(),
  qty: z.coerce.number().positive().max(1e9).optional(),
  pricingUnit: z.enum(UNITS).optional(),
  serviceId: uuid.optional(),
  cancel: z.boolean().optional(), restore: z.boolean().optional(),
  lineReason: z.string().trim().min(3, 'سبب الإلغاء/الاستعادة/تعديل الكمية مطلوب').max(500).optional(),
}).strict();
const addS = z.object({
  serviceId: uuid.optional().nullable(),
  manualServiceName: z.string().trim().min(2).max(120).optional().nullable(),
  saveToCatalog: z.boolean().optional(),
  description: z.string().trim().max(300).optional(),
  quantity: z.coerce.number().positive().max(1e9).optional().nullable(),
  pricingUnit: z.enum(UNITS),
  unitPrice: z.coerce.number().min(0).max(1e9),
  // عند تمرير jobId يُضاف كبند مصنعية مرتبط بالأَتواب المحددة ويُحمَّل على تكلفة المتبقي بالمخزون
  jobId: uuid.optional().nullable(),
  batchId: uuid.optional().nullable(),
  scope: serviceScopeSchema.optional(),
  overrideReason: z.string().trim().max(500).optional().nullable(),
  addedReason: z.string().trim().max(500).optional().nullable(),
  confirmDuplicate: z.boolean().optional(),
  soldPolicy: z.enum(['EXPENSE', 'COGS']).optional(),
}).strict();
export const reviseInvoiceInput = z.object({
  requestId: uuid, expectedRevision: z.coerce.number().int().min(0),
  reason: z.string().trim().min(3, 'سبب التعديل مطلوب').max(500),
  supplierInvoiceNo: z.string().trim().min(1).max(100).optional(),
  notes: z.string().trim().max(1000).optional(),
  discount: adjustS.nullish(), tax: adjustS.nullish(),
  lines: z.array(lineEditS).max(500).default([]),
  addServices: z.array(addS).max(50).default([]),
}).strict();
export type ReviseInvoiceInput = z.infer<typeof reviseInvoiceInput>;

type UnitRow = {
  kind: 'BILLING' | 'DIRECT' | 'EXTRA'; id: string; name: string; serviceId: string | null; receivedServiceId: string | null;
  qty: number; price: number; unit: Unit; total: number; active: boolean;
};
const snapUnits = (us: UnitRow[]) => us.map((u) => ({ kind: u.kind, id: u.id, service: u.name, serviceId: u.serviceId, qty: u.qty, price: u.price, unit: u.unit, total: u.total, active: u.active }));
const effTotal = (u: UnitRow) => (u.active ? u.total : 0);

/** توزيع صافي مبلغ على بنود بنسبة إجمالياتها مع تثبيت الباقي على آخر بند غير صفري (المجموع = الصافي بالضبط). */
function allocate(net: number, totals: number[]): number[] {
  const sum = totals.reduce((n, x) => n + x, 0);
  const out = totals.map(() => 0);
  if (!(sum > 0)) return out;
  let left = round2(net), last = -1;
  totals.forEach((t, i) => { if (t > 0) last = i; });
  totals.forEach((t, i) => {
    if (t <= 0) return;
    const v = i === last ? left : round2((net * t) / sum);
    out[i] = v; left = round2(left - v);
  });
  return out;
}

async function loadUnits(db: PoolClient, companyId: string, invoiceId: string): Promise<UnitRow[]> {
  const b = (await db.query<{ id: string; name: string; sid: string | null; rsid: string | null; qty: string; price: string | null; unit: Unit; total: string | null; excl: string | null }>(
    `SELECT b.id, COALESCE(ap.name, js.name) AS name, COALESCE(b.approved_service_id, js.service_id) AS sid, js.service_id AS rsid, b.billable_qty AS qty, b.unit_price AS price, b.pricing_unit AS unit, b.total, b.invoice_excluded_at::text AS excl
       FROM external_service_billing_lines b JOIN external_job_services js ON js.id=b.job_service_id LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id
      WHERE b.company_id=$1 AND b.invoice_id=$2 ORDER BY b.id`, [companyId, invoiceId])).rows;
  const d = (await db.query<{ id: string; name: string; sid: string; qty: string; price: string; unit: Unit; total: string; canc: string | null }>(
    `SELECT d.id, p.name, d.service_id AS sid, d.quantity AS qty, d.unit_price AS price, d.pricing_unit AS unit, d.total, d.cancelled_at::text AS canc
       FROM external_service_direct_lines d JOIN external_job_preparation_types p ON p.id=d.service_id WHERE d.company_id=$1 AND d.invoice_id=$2 ORDER BY d.id`, [companyId, invoiceId])).rows;
  const x = (await db.query<{ id: string; name: string; sid: string; qty: string; price: string; unit: Unit; total: string; canc: string | null }>(
    `SELECT e.id, p.name, e.service_id AS sid, e.quantity AS qty, e.unit_price AS price, e.pricing_unit AS unit, e.total, e.cancelled_at::text AS canc
       FROM external_service_invoice_extra_lines e JOIN external_job_preparation_types p ON p.id=e.service_id WHERE e.company_id=$1 AND e.invoice_id=$2 ORDER BY e.created_at, e.id`, [companyId, invoiceId])).rows;
  return [
    ...b.map((r): UnitRow => ({ kind: 'BILLING', id: r.id, name: r.name, serviceId: r.sid, receivedServiceId: r.rsid, qty: Number(r.qty), price: Number(r.price ?? 0), unit: r.unit, total: Number(r.total ?? 0), active: !r.excl })),
    ...d.map((r): UnitRow => ({ kind: 'DIRECT', id: r.id, name: r.name, serviceId: r.sid, receivedServiceId: null, qty: Number(r.qty), price: Number(r.price), unit: r.unit, total: Number(r.total), active: !r.canc })),
    ...x.map((r): UnitRow => ({ kind: 'EXTRA', id: r.id, name: r.name, serviceId: r.sid, receivedServiceId: null, qty: Number(r.qty), price: Number(r.price), unit: r.unit, total: Number(r.total), active: !r.canc })),
  ];
}

async function supplierBalance(db: PoolClient, companyId: string, supplierId: string, ccy: string): Promise<number> {
  const r = await db.query<{ b: string | null }>(
    `SELECT round(sum(jl.credit - jl.debit),2)::text AS b FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
      WHERE je.company_id=$1 AND je.status='POSTED' AND jl.party_type='SUPPLIER' AND jl.party_id=$2 AND jl.currency_code=$3`, [companyId, supplierId, ccy]);
  return Number(r.rows[0]?.b ?? 0);
}

type LoadRow = { id: string; billing_line_id: string; roll_id: string; share0: number; cap0: number; rem0: number | null; adj_share: number; rem_last: number | null; status: string; cur_len: number; unit_cost: number | null; roll_ccy: string | null };
type LoadAdj = { loadId: string; rollId: string; deltaShare: number; stock: number; cogs: number; expense: number; remaining: number; before: number | null; after: number | null; deltaPerM: number };

export type ReviseResult = {
  invoiceId: string; invoiceNo: string; revisionNo: number; revisionId: string | null; currency: string; duplicate?: boolean;
  before: { subtotal: number; discount: number; tax: number; total: number };
  after: { subtotal: number; discount: number; tax: number; total: number };
  delta: number; entryId: string | null; entryNo: string | null;
  balance: { before: number; after: number; side: 'CREDIT_TO_SUPPLIER' | 'DEBIT_TO_US' | 'ZERO' };
  gl: { inventory: number; cogs: number; expense: number; ap: number };
  rolls: Array<{ rollId: string; barcode?: string; itemName?: string | null; colorName?: string | null; deltaStock: number; deltaCogs: number; deltaExpense: number; unitCostBefore: number | null; unitCostAfter: number | null; remainingLenM: number | null; reason?: string | null }>;
  lines: Array<{ kind: string; id: string; service: string; totalBefore: number; totalAfter: number; activeBefore: boolean; activeAfter: boolean }>;
};

const sideOf = (b: number): ReviseResult['balance']['side'] => (b > 0.004 ? 'CREDIT_TO_SUPPLIER' : b < -0.004 ? 'DEBIT_TO_US' : 'ZERO');

export async function reviseServiceInvoice(
  db: PoolClient, companyId: string, userId: string, invoiceId: string, raw: unknown,
  perms: { canCancel: boolean; canManageCatalog?: boolean; role?: string; customPerms?: boolean; matrix?: string[] },
): Promise<ReviseResult> {
  const input = reviseInvoiceInput.parse(raw);
  // تكرار الطلب نفسه (إعادة إرسال): يُرجَع الناتج المحفوظ دون تنفيذ ثانٍ
  const dup = (await db.query<{ id: string; invoice_id: string; revision_no: number; effects: ReviseResult }>(
    `SELECT id, invoice_id, revision_no, effects FROM external_service_invoice_revisions WHERE company_id=$1 AND request_id=$2`, [companyId, input.requestId])).rows[0];
  if (dup) {
    if (dup.invoice_id !== invoiceId) fail('معرّف الطلب مستخدم لفاتورة أخرى', 'DUPLICATE');
    return { ...dup.effects, duplicate: true };
  }
  const inv = (await db.query('SELECT * FROM external_service_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [invoiceId, companyId])).rows[0];
  if (!inv) fail('الفاتورة غير موجودة', 'NOT_FOUND');
  if (inv.status !== 'POSTED') fail('الفاتورة ملغاة؛ لا يمكن تعديلها', 'INVALID_STATE');
  if (Number(inv.revision_no) !== input.expectedRevision) fail('عُدّلت الفاتورة من مستخدم آخر أو في نافذة أخرى؛ أعد فتحها ثم عدّل', 'CONFLICT');
  const cur: string = inv.currency_code;
  const today = todayYmd();
  await assertPeriodOpen(db, companyId, today);

  const units = await loadUnits(db, companyId, invoiceId);
  const before = {
    subtotal: round2(Number(inv.subtotal ?? inv.total)), discount: round2(Number(inv.discount_amount ?? 0)), tax: round2(Number(inv.tax_amount ?? 0)), total: round2(Number(inv.total)),
  };
  const beforeState = {
    supplierInvoiceNo: inv.supplier_invoice_no, notes: inv.notes ?? null,
    discountSpec: inv.discount_type ? { type: inv.discount_type, value: Number(inv.discount_value) } : null,
    taxSpec: inv.tax_type ? { type: inv.tax_type, value: Number(inv.tax_value) } : null,
    ...before, units: snapUnits(units),
  };
  const oldEff = units.map(effTotal);
  const beforeActive = new Map(units.map((u) => [u.id, u.active]));
  const origUnit = new Map(units.map((u) => [u.id, u.unit]));
  const beforeTotals = new Map(units.map((u) => [u.id, effTotal(u)]));

  // ── تطبيق تعديلات البنود (بالذاكرة ثم الحفظ) ──
  const byKey = new Map(units.map((u) => [`${u.kind}:${u.id}`, u]));
  const touched = new Set<UnitRow>();
  const billingUpdates = new Map<string, { overrideReason?: string; serviceChange?: { from: string | null; to: string | null; reason: string }; exclude?: 'SET' | 'CLEAR'; reason?: string }>();
  const unitLineReason = new Map<UnitRow, string>();
  for (const e of input.lines) {
    const u = byKey.get(`${e.kind}:${e.id}`);
    if (!u) fail('بند لا يتبع هذه الفاتورة');
    const unit = u!;
    if ((e.cancel || e.restore) && !perms.canCancel) fail('ليست لديك صلاحية إلغاء/استعادة الخدمات', 'FORBIDDEN');
    if (e.cancel && e.restore) fail('لا يجتمع الإلغاء والاستعادة على بند واحد');
    if (e.cancel || e.restore) {
      if (!e.lineReason) fail('سبب الإلغاء/الاستعادة مطلوب لكل خدمة');
      if (e.cancel && !unit.active) fail(`الخدمة «${unit.name}» ملغاة مسبقاً`, 'INVALID_STATE');
      if (e.restore && unit.active) fail(`الخدمة «${unit.name}» غير ملغاة`, 'INVALID_STATE');
      if ((e.unitPrice != null || e.qty != null || e.pricingUnit || e.serviceId) && e.cancel) fail('لا تُعدَّل بيانات خدمة أثناء إلغائها');
      unit.active = Boolean(e.restore);
      unitLineReason.set(unit, e.lineReason!);
      touched.add(unit);
    }
    if (e.unitPrice != null || e.qty != null || e.pricingUnit || e.serviceId) {
      if (!unit.active) fail(`الخدمة «${unit.name}» ملغاة؛ استعدها أولاً`, 'INVALID_STATE');
      if (e.qty != null && Math.abs(e.qty - unit.qty) > 1e-9 && unit.kind === 'BILLING' && !e.lineReason) fail('سبب تعديل الكمية المحتسبة مطلوب');
      if (e.unitPrice != null) unit.price = e.unitPrice;
      if (e.qty != null) unit.qty = e.qty;
      if (e.pricingUnit) unit.unit = e.pricingUnit;
      if (e.serviceId && e.serviceId !== unit.serviceId) {
        const s = (await db.query<{ id: string; name: string; is_active: boolean }>('SELECT id, name, is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2', [e.serviceId, companyId])).rows[0];
        if (!s) fail('الخدمة غير موجودة في دليل الخدمات', 'NOT_FOUND');
        if (!s!.is_active) fail('الخدمة موقوفة في الدليل');
        if (unit.kind === 'BILLING') billingUpdates.set(unit.id, { ...(billingUpdates.get(unit.id) ?? {}), serviceChange: { from: unit.serviceId, to: s!.id, reason: e.lineReason ?? input.reason } });
        unit.serviceId = s!.id; unit.name = s!.name;
      }
      if (e.lineReason && !unitLineReason.has(unit)) unitLineReason.set(unit, e.lineReason);
      unit.total = round2(unit.qty * unit.price);
      if (unit.total > 9999999999.99) fail('إجمالي البند يتجاوز الحد المسموح');
      touched.add(unit);
    }
  }
  // خدمات مضافة: إن ارتبطت بمستند (jobId) تُسجَّل كبند BILLING مرتبط بالأَتواب المحددة وتُحمَّل على تكلفة المتبقي بالمخزون؛
  // وإلا تبقى كبند EXTRA مالي بحت يُرحَّل لمصروف الأجرة (للتوافق الكامل مع السلوك السابق).
  const added: UnitRow[] = [];
  const newScopedMeta = new Map<string, { jobId: string; jobServiceId: string; batchId: string | null; singleItemId: string | null; soldPolicy: SoldCostPolicy }>();
  const actor = {
    sub: userId, companyId,
    role: perms.role,
    customPerms: perms.customPerms,
    matrix: perms.matrix ?? (perms.canManageCatalog ? ['p:external.service_catalog.edit'] : []),
  };
  for (const a of input.addServices) {
    if (a.jobId) {
      const { job, batch } = await loadDocumentJobAndRolls(db, companyId, a.jobId, a.batchId ?? null);
      if (job.supplier_id !== inv.supplier_id) fail('المستند المحدد يتبع مورداً مختلفاً عن مورد الفاتورة');
      const soldPolicy: SoldCostPolicy = a.soldPolicy ?? 'COGS';
      const ins = await insertScopedAddedBillingLine(db, companyId, actor, {
        jobId: job.id,
        batchId: batch?.id ?? null,
        supplierId: inv.supplier_id,
        jobKind: job.job_kind,
        qtyUnit: job.qty_unit,
        serviceId: a.serviceId,
        manualServiceName: a.manualServiceName,
        saveToCatalog: a.saveToCatalog,
        scope: a.scope ?? { type: 'DOC' },
        pricingUnit: a.pricingUnit,
        billableQty: a.quantity ?? null,
        overrideReason: a.overrideReason ?? null,
        unitPrice: a.unitPrice,
        currencyCode: cur,
        reason: a.addedReason?.trim() || input.reason,
        confirmDuplicate: a.confirmDuplicate,
        soldPolicy,
        status: 'INVOICED',
        invoiceId,
      });
      newScopedMeta.set(ins.billingLineId, { jobId: job.id, jobServiceId: ins.jobServiceId, batchId: batch?.id ?? null, singleItemId: ins.resolved.singleItemId, soldPolicy });
      const qVal: number = ins.qty;
      added.push({ kind: 'BILLING', id: ins.billingLineId, name: ins.service.name, serviceId: ins.service.serviceId, receivedServiceId: null, qty: qVal, price: a.unitPrice, unit: a.pricingUnit, total: ins.total ?? round2(qVal * a.unitPrice), active: true });
      continue;
    }
    if (!a.serviceId) return fail('الخدمة مطلوبة عند إضافة بند مالي مباشر على الفاتورة');
    if (a.quantity == null || !(a.quantity > 0)) return fail('الكمية مطلوبة ويجب أن تكون أكبر من صفر');
    const svcId: string = a.serviceId;
    const extraQty: number = a.quantity;
    const s = (await db.query<{ id: string; name: string; is_active: boolean }>('SELECT id, name, is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2', [svcId, companyId])).rows[0];
    if (!s) return fail('الخدمة غير موجودة في دليل الخدمات', 'NOT_FOUND');
    if (!s.is_active) return fail('الخدمة موقوفة في الدليل');
    const ins = (await db.query<{ id: string }>(
      `INSERT INTO external_service_invoice_extra_lines (company_id,invoice_id,service_id,description,quantity,pricing_unit,unit_price,total,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [companyId, invoiceId, svcId, a.description || null, extraQty, a.pricingUnit, a.unitPrice, round2(extraQty * a.unitPrice), userId])).rows[0];
    added.push({ kind: 'EXTRA', id: ins.id, name: s.name, serviceId: svcId, receivedServiceId: null, qty: extraQty, price: a.unitPrice, unit: a.pricingUnit, total: round2(extraQty * a.unitPrice), active: true });
  }
  const all = [...units, ...added];

  // ── إعادة احتساب الإجمالي والحسم والضريبة ──
  const subtotal = round2(all.reduce((n, u) => n + effTotal(u), 0));
  const discount = input.discount === undefined ? (inv.discount_type ? { type: inv.discount_type as 'FIXED' | 'PERCENT', value: Number(inv.discount_value) } : null) : input.discount;
  const tax = input.tax === undefined ? (inv.tax_type ? { type: inv.tax_type as 'FIXED' | 'PERCENT', value: Number(inv.tax_value) } : null) : input.tax;
  if (!(subtotal > 0)) fail('لا يمكن أن يصبح إجمالي الفاتورة صفراً؛ استخدم إلغاء الفاتورة بالكامل', 'INVALID_STATE');
  const adj = computeInvoiceAdjust(subtotal, discount, tax);
  const after = { subtotal: adj.subtotal, discount: adj.discountAmount, tax: adj.taxAmount, total: adj.net };
  const supplierInvoiceNo = input.supplierInvoiceNo ?? inv.supplier_invoice_no;
  const notes = input.notes ?? inv.notes ?? null;
  const delta = round2(after.total - before.total);
  const headerChanged = supplierInvoiceNo !== inv.supplier_invoice_no || (notes ?? null) !== (inv.notes ?? null);
  const unitsChanged = touched.size > 0 || added.length > 0;
  const adjChanged = input.discount !== undefined || input.tax !== undefined;
  if (!unitsChanged && !headerChanged && !adjChanged) fail('لا توجد تغييرات لحفظها');

  // ── توزيع الفرق على البنود ثم على أتواب كل بند (حسب التحميل الأصلي) ──
  const newEff = allocate(after.total, all.map(effTotal));
  const oldEffAll = allocate(before.total, [...oldEff, ...added.map(() => 0)]);
  const rateCache = new Map<string, number | null>();
  const unitsPerUsd = async (c: string) => { if (c === 'USD') return 1; if (!rateCache.has(c)) { const r = await getExchangeRateToUsdTx(db, companyId, c); rateCache.set(c, r && r > 0 ? Number(r) : null); } return rateCache.get(c)!; };
  const loads = (await db.query<{ id: string; billing_line_id: string; roll_id: string; share0: string; cap0: string; rem0: string | null; adj_share: string; rem_last: string | null; status: string; cur_len: string; unit_cost: string | null; roll_ccy: string | null }>(
    `SELECT l.id, l.billing_line_id, l.roll_id, l.share_amount AS share0, l.capitalized_amount AS cap0, l.remaining_len_m AS rem0,
            COALESCE((SELECT sum(a.delta_share) FROM external_service_cost_load_adjustments a WHERE a.load_id=l.id AND a.reversed_at IS NULL),0) AS adj_share,
            (SELECT a.remaining_len_m FROM external_service_cost_load_adjustments a WHERE a.load_id=l.id AND a.reversed_at IS NULL ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS rem_last,
            r.status, r.length_m AS cur_len, r.unit_cost, r.currency_code AS roll_ccy
       FROM external_service_cost_loads l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
      WHERE l.company_id=$1 AND l.invoice_id=$2 AND l.reversed_at IS NULL ORDER BY l.id FOR UPDATE OF r`, [companyId, invoiceId])).rows
    .map((r): LoadRow => ({ id: r.id, billing_line_id: r.billing_line_id, roll_id: r.roll_id, share0: Number(r.share0), cap0: Number(r.cap0), rem0: r.rem0 == null ? null : Number(r.rem0), adj_share: Number(r.adj_share), rem_last: r.rem_last == null ? null : Number(r.rem_last), status: r.status, cur_len: Number(r.cur_len), unit_cost: r.unit_cost == null ? null : Number(r.unit_cost), roll_ccy: r.roll_ccy }));
  const loadAdjs: LoadAdj[] = [];
  const newScopedPlans: LoadPlan[] = [];
  let glExpense = 0, glStock = 0, glCogs = 0;
  const runningCost = new Map<string, number | null>(loads.map((l) => [l.roll_id, l.unit_cost]));
  for (let i = 0; i < all.length; i += 1) {
    const u = all[i];
    const d = round2(newEff[i] - oldEffAll[i]);
    const scopedMeta = newScopedMeta.get(u.id);
    if (scopedMeta) {
      if (d !== 0) {
        const plans = await planCostLoads(db, companyId, cur, [{
          id: u.id, job_id: scopedMeta.jobId, job_service_id: scopedMeta.jobServiceId,
          fabric_item_id: scopedMeta.singleItemId, batch_id: scopedMeta.batchId,
          pricing_unit: u.unit, total: String(d), currency_code: cur, origin: 'BILLING_ADDED',
        }], { soldPolicy: scopedMeta.soldPolicy, forUpdate: true });
        if (!plans.length) { glExpense = round2(glExpense + d); }
        else {
          for (const p of plans) {
            glStock = round2(glStock + p.capInv);
            glCogs = round2(glCogs + p.cogsInv);
            glExpense = round2(glExpense + p.expInv);
            newScopedPlans.push(p);
          }
        }
      }
      continue;
    }
    const unitSwitched = u.kind === 'BILLING' && u.unit !== origUnit.get(u.id) && u.active;
    if (d === 0 && !unitSwitched) continue;
    const ls = u.kind === 'BILLING' ? loads.filter((l) => l.billing_line_id === u.id) : [];
    if (!ls.length) { glExpense = round2(glExpense + d); continue; }
    const wts = ls.map((l) => { const cs = l.share0 + l.adj_share; return cs > 0 ? cs : l.share0 > 0 ? l.share0 : 1; });
    const W = wts.reduce((n, x) => n + x, 0);
    // تغيير وحدة التسعير يغيّر أساس توزيع القيمة على الأتواب (توب = متساوٍ، كغ = الوزن، متر = الطول): تُعاد الحصص من أساس الوحدة الجديدة
    // ثم يُحسب فرق كل توب عن حصته الحالية؛ ويبقى التوزيع النسبي القديم لتغيير السعر/الكمية فقط.
    let targetDl: number[] | null = null;
    if (u.kind === 'BILLING' && u.unit !== origUnit.get(u.id) && u.active) {
      const rb = (await db.query<{ job_id: string; batch_id: string | null; fabric_item_id: string | null; svc: string; origin: string }>(
        'SELECT job_id, batch_id, fabric_item_id, job_service_id AS svc, origin FROM external_service_billing_lines WHERE id=$1 AND company_id=$2', [u.id, companyId])).rows[0];
      const rows = rb ? (rb.origin === 'BILLING_ADDED'
        ? (await db.query<{ roll_id: string; len: string; kg: string | null }>(
            `SELECT br.roll_id, COALESCE(q.length_m, r.length_m) AS len, q.weight_kg AS kg
               FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id AND r.company_id=br.company_id
               LEFT JOIN external_job_return_lines q ON q.id=br.return_line_id AND q.company_id=br.company_id
              WHERE br.company_id=$1 AND br.billing_line_id=$2`, [companyId, u.id])).rows
        : (await db.query<{ roll_id: string; len: string; kg: string | null }>(
            `SELECT q.result_roll_id AS roll_id, q.length_m AS len, q.weight_kg AS kg
               FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
              WHERE q.company_id=$1 AND q.job_id=$2 AND ($3::uuid IS NULL OR q.batch_id=$3) AND ($4::uuid IS NULL OR r.item_id=$4)`,
            [companyId, rb.job_id, rb.batch_id, rb.fabric_item_id])).rows) : [];
      const m = new Map(rows.map((r) => [r.roll_id, { len: Number(r.len), kg: r.kg == null ? null : Number(r.kg) }]));
      if (ls.every((l) => m.has(l.roll_id))) {
        const useKg = u.unit === 'KG' && ls.every((l) => (m.get(l.roll_id)!.kg ?? 0) > 0);
        const w = ls.map((l) => (u.unit === 'ROLL' ? 1 : useKg ? m.get(l.roll_id)!.kg! : m.get(l.roll_id)!.len));
        const tgt = allocate(newEff[i], w);
        targetDl = ls.map((l, k) => round2(tgt[k] - (l.share0 + l.adj_share)));
        // فرق التقريب بين مجموع فروق الأتواب وفرق البند يُحمَّل على آخر توب
        targetDl[ls.length - 1] = round2(targetDl[ls.length - 1] + (d - targetDl.reduce((n, x) => n + x, 0)));
      }
    }
    let left = d;
    for (let k = 0; k < ls.length; k += 1) {
      const l = ls[k];
      const dl = targetDl ? targetDl[k] : k === ls.length - 1 ? left : round2((d * wts[k]) / W);
      left = round2(left - dl);
      if (dl === 0) continue;
      const r0 = l.share0 > 0 ? Math.min(1, l.cap0 / l.share0) : 0;
      const capT = round2(dl * r0);
      let expP = round2(dl - capT);
      // نسبة ما بقي بالمخزون من الكمية المحمَّل عليها أصلاً (دائماً مقابل الكمية عند التحميل لا عند آخر تسوية): الباقي لتكلفة الوحدة، والمباع لتكلفة المبيعات
      const remBase = l.rem0 ?? 0;
      const f = CAP_STATUSES.includes(l.status) && l.cur_len > 0 ? (remBase > 0 ? Math.min(1, l.cur_len / remBase) : 1) : 0;
      let stock = round2(capT * f);
      const cogs = round2(capT - stock);
      const curCost = runningCost.get(l.roll_id) ?? null;
      let rr = 1, applicable = stock !== 0 && curCost != null && !!l.roll_ccy && l.cur_len > 0;
      if (applicable && l.roll_ccy !== cur) {
        const ri = await unitsPerUsd(cur), rb = await unitsPerUsd(String(l.roll_ccy));
        if (!ri || !rb) applicable = false; else rr = rb / ri;
      }
      if (stock !== 0 && !applicable) { expP = round2(expP + stock); stock = 0; }
      let deltaPerM = 0, after: number | null = curCost;
      if (stock !== 0 && applicable) {
        deltaPerM = (stock * rr) / l.cur_len;
        let nu = round4((curCost as number) + deltaPerM);
        if (nu < 0) {
          // لا تكلفة سالبة: يُخفَّض حتى الصفر والباقي لمصروف الأجرة
          const maxStock = round2(-((curCost as number) * l.cur_len) / rr);
          expP = round2(expP + (stock - maxStock)); stock = maxStock; deltaPerM = -(curCost as number); nu = 0;
        }
        after = nu; runningCost.set(l.roll_id, nu);
      }
      loadAdjs.push({ loadId: l.id, rollId: l.roll_id, deltaShare: dl, stock, cogs, expense: expP, remaining: l.cur_len, before: curCost, after, deltaPerM });
      glStock = round2(glStock + stock); glCogs = round2(glCogs + cogs); glExpense = round2(glExpense + expP);
    }
  }
  // أي فرق تقريب بين مجموع التوزيع وصافي الفرق يُرحَّل للمصروف حتى يتوازن القيد
  const resid = round2(delta - (glStock + glCogs + glExpense));
  if (resid !== 0) glExpense = round2(glExpense + resid);

  // ── الحفظ ──
  await assertSupplierInvoiceNoFree(db, companyId, String(inv.supplier_id), supplierInvoiceNo, cur, invoiceId);
  const rev = (await db.query<{ id: string }>(
    `INSERT INTO external_service_invoice_revisions (company_id,invoice_id,revision_no,request_id,reason,currency_code,subtotal_before,subtotal_after,discount_before,discount_after,tax_before,tax_after,total_before,total_after,before_state,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16) RETURNING id`,
    [companyId, invoiceId, Number(inv.revision_no) + 1, input.requestId, input.reason, cur, before.subtotal, after.subtotal, before.discount, after.discount, before.tax, after.tax, before.total, after.total, JSON.stringify(beforeState), userId])).rows[0];
  for (const u of touched) {
    const reason = unitLineReason.get(u) ?? null;
    if (u.kind === 'BILLING') {
      const up = billingUpdates.get(u.id);
      const wasActive = beforeActive.get(u.id) as boolean;
      await db.query(
        `UPDATE external_service_billing_lines SET unit_price=$2, billable_qty=$3, pricing_unit=$4, total=$5,
                override_reason=COALESCE($6::text, override_reason),
                approved_service_id=CASE WHEN $7::boolean THEN $8::uuid ELSE approved_service_id END,
                service_changed_by=CASE WHEN $7::boolean THEN $9::uuid ELSE service_changed_by END, service_changed_at=CASE WHEN $7::boolean THEN now() ELSE service_changed_at END,
                service_change_reason=CASE WHEN $7::boolean THEN $10::text ELSE service_change_reason END,
                invoice_excluded_at=CASE WHEN $11::boolean AND NOT $12::boolean THEN now() WHEN $12::boolean THEN NULL ELSE invoice_excluded_at END,
                invoice_excluded_by=CASE WHEN $11::boolean AND NOT $12::boolean THEN $9::uuid WHEN $12::boolean THEN NULL ELSE invoice_excluded_by END,
                invoice_excluded_reason=CASE WHEN $11::boolean AND NOT $12::boolean THEN $13::text WHEN $12::boolean THEN NULL ELSE invoice_excluded_reason END
          WHERE id=$1 AND company_id=$14`,
        [u.id, u.price, u.qty, u.unit, u.total, reason, Boolean(up?.serviceChange),
          up?.serviceChange ? (up.serviceChange.to === (units.find((x) => x.id === u.id)?.receivedServiceId ?? null) ? null : up.serviceChange.to) : null,
          userId, up?.serviceChange?.reason ?? null, wasActive !== u.active, u.active, reason, companyId]);
      if (up?.serviceChange) {
        const nm = async (id: string | null) => (id ? (await db.query<{ name: string }>('SELECT name FROM external_job_preparation_types WHERE id=$1', [id])).rows[0]?.name ?? null : null);
        await db.query(
          `INSERT INTO external_service_billing_service_changes (company_id, billing_line_id, from_service_id, from_service_name, to_service_id, to_service_name, reason, changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [companyId, u.id, up.serviceChange.from, await nm(up.serviceChange.from), up.serviceChange.to, await nm(up.serviceChange.to), `تعديل فاتورة ${inv.invoice_no}: ${up.serviceChange.reason}`, userId]);
      }
    } else {
      const tbl = u.kind === 'DIRECT' ? 'external_service_direct_lines' : 'external_service_invoice_extra_lines';
      const wasActive = beforeActive.get(u.id) as boolean;
      await db.query(
        `UPDATE ${tbl} SET service_id=$2, quantity=$3, pricing_unit=$4, unit_price=$5, total=$6,
                cancelled_at=CASE WHEN $7::boolean AND NOT $8::boolean THEN now() WHEN $8::boolean THEN NULL ELSE cancelled_at END,
                cancelled_by=CASE WHEN $7::boolean AND NOT $8::boolean THEN $9::uuid WHEN $8::boolean THEN NULL ELSE cancelled_by END,
                cancel_reason=CASE WHEN $7::boolean AND NOT $8::boolean THEN $10::text WHEN $8::boolean THEN NULL ELSE cancel_reason END
          WHERE id=$1 AND company_id=$11`,
        [u.id, u.serviceId, u.qty, u.unit, u.price, u.total, wasActive !== u.active, u.active, userId, reason, companyId]);
    }
  }
  await db.query(
    `UPDATE external_service_invoices SET supplier_invoice_no=$3, notes=$4, subtotal=$5, discount_type=$6, discount_value=$7, discount_amount=$8, tax_type=$9, tax_value=$10, tax_amount=$11, total=$12, revision_no=revision_no+1
      WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, supplierInvoiceNo, notes, after.subtotal, adj.discountAmount > 0 ? discount!.type : null, adj.discountAmount > 0 ? discount!.value : null, adj.discountAmount,
      adj.taxAmount > 0 ? tax!.type : null, adj.taxAmount > 0 ? tax!.value : null, adj.taxAmount, after.total]).catch((e: { code?: string }) => {
    if (e?.code === '23505') fail('فاتورة المورد بهذا الرقم والعملة مسجّلة مسبقاً؛ لا تُكرَّر المديونية', 'DUPLICATE');
    throw e;
  });
  for (const a of loadAdjs) {
    await db.query(
      `INSERT INTO external_service_cost_load_adjustments (company_id,revision_id,load_id,roll_id,delta_share,delta_stock,delta_cogs,delta_expense,remaining_len_m,unit_cost_before,unit_cost_after,delta_per_m) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [companyId, rev.id, a.loadId, a.rollId, a.deltaShare, a.stock, a.cogs, a.expense, a.remaining, a.before, a.after, a.deltaPerM]);
    if (a.stock !== 0 && a.after != null) await db.query('UPDATE fabric_rolls SET unit_cost=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [a.rollId, companyId, a.after]);
  }
  if (newScopedPlans.length) {
    await applyCostLoads(db, companyId, invoiceId, cur, newScopedPlans, { createdInRevisionId: rev.id });
  }

  // ── قيد التسوية (بتاريخ يوم التعديل) ──
  let entryId: string | null = null, entryNo: string | null = null;
  if (delta !== 0 || glStock !== 0 || glCogs !== 0 || glExpense !== 0) {
    await ensureCompanyExternalJobCoa(db, companyId);
    if (glCogs !== 0) await ensureCompanyInvoiceGlAccounts(db, companyId);
    const apId = await getGlAccountIdByKey(db, companyId, GL_KEYS.AP);
    const feeId = await getGlAccountIdByKey(db, companyId, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE);
    const mk = (glAccountId: string, signed: number, description: string, party = false) => ({
      glAccountId, debit: signed > 0 ? signed : 0, credit: signed < 0 ? -signed : 0, currencyCode: cur, description,
      ...(party ? { partyType: 'SUPPLIER', partyId: inv.supplier_id as string } : {}),
    });
    const lines = [
      ...(delta !== 0 ? [mk(apId, -delta, `ذمة مورد — تسوية فاتورة مصنعية ${inv.invoice_no}`, true)] : []),
      ...(glStock !== 0 ? [mk(await getGlAccountIdByKey(db, companyId, GL_KEYS.INVENTORY), glStock, `تسوية تكلفة خدمات محمّلة على مخزون — ${inv.invoice_no}`)] : []),
      ...(glCogs !== 0 ? [mk(await getGlAccountIdByKey(db, companyId, GL_KEYS.COGS), glCogs, `تسوية تكلفة مبيعات (حصة المباع من التحميل) — ${inv.invoice_no}`)] : []),
      ...(glExpense !== 0 ? [mk(feeId, glExpense, `تسوية أجرة خدمات مصنعية — ${inv.invoice_no}`)] : []),
    ];
    if (lines.length >= 2) {
      entryId = await insertBalancedJournal(db, {
        companyId, entryDate: today, sourceType: 'EXTERNAL_JOB_FEE_ADJUSTMENT', sourceId: rev.id, userId,
        description: `تسوية فاتورة خدمات مصنعية ${inv.invoice_no} — تعديل رقم ${Number(inv.revision_no) + 1}: ${input.reason}`.slice(0, 480), lines,
      });
      entryNo = (await db.query<{ entry_no: string }>('SELECT entry_no FROM journal_entries WHERE id=$1', [entryId])).rows[0]?.entry_no ?? null;
    }
  }

  const afterUnits = all;
  const balAfter = await supplierBalance(db, companyId, inv.supplier_id, cur);
  const result: ReviseResult = {
    invoiceId, invoiceNo: inv.invoice_no, revisionNo: Number(inv.revision_no) + 1, revisionId: rev.id, currency: cur,
    before, after, delta, entryId, entryNo,
    balance: { before: round2(balAfter - delta), after: balAfter, side: sideOf(balAfter) },
    gl: { inventory: glStock, cogs: glCogs, expense: glExpense, ap: delta },
    rolls: [
      ...loadAdjs.map((a) => ({ rollId: a.rollId, deltaStock: a.stock, deltaCogs: a.cogs, deltaExpense: a.expense, unitCostBefore: a.before, unitCostAfter: a.after, remainingLenM: a.remaining })),
      ...newScopedPlans.map((p) => ({ rollId: p.rollId, barcode: p.barcode, itemName: p.itemName, colorName: p.colorName, deltaStock: p.capInv, deltaCogs: p.cogsInv, deltaExpense: p.expInv, unitCostBefore: p.before, unitCostAfter: p.after, remainingLenM: p.remaining, reason: p.reason })),
    ],
    lines: afterUnits.map((u) => ({ kind: u.kind, id: u.id, service: u.name, totalBefore: beforeTotals.get(u.id) ?? 0, totalAfter: effTotal(u), activeBefore: beforeActive.get(u.id) ?? false, activeAfter: u.active })),
  };
  await db.query(
    `UPDATE external_service_invoice_revisions SET entry_id=$2, after_state=$3::jsonb, effects=$4::jsonb WHERE id=$1`,
    [rev.id, entryId, JSON.stringify({ supplierInvoiceNo, notes, discountSpec: discount, taxSpec: tax, ...after, units: snapUnits(afterUnits) }), JSON.stringify(result)]);
  await recordPartyAuditEvent(db, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: inv.supplier_id,
    action: 'SERVICE_INVOICE_REVISED',
    categoryGroup: 'FINANCIAL',
    entityType: 'external_service_invoice',
    entityId: invoiceId,
    referenceType: 'EXTERNAL_SERVICE_INVOICE',
    referenceId: invoiceId,
    referenceNo: inv.invoice_no,
    status: 'CONFIRMED',
    amount: after.total,
    currencyCode: cur,
    financialDelta: round2(-delta),
    reason: input.reason,
    description: `تعديل فاتورة خدمات مصنعية ${inv.invoice_no} (تعديل ${result.revisionNo}) من ${before.total} إلى ${after.total} ${cur}`,
    before: { total: before.total, currencyCode: cur },
    after: { total: after.total, currencyCode: cur, revisionNo: result.revisionNo },
    eventKey: `ESI_REV:${invoiceId}:${result.revisionNo}`,
    extra: { revisionNo: result.revisionNo, totalBefore: before.total, totalAfter: after.total, currency: cur, entryNo, gl: result.gl },
  });
  return result;
}

/** عند إلغاء فاتورة كاملة: يُعكس كل قيود التسوية السابقة وتُعاد تكلفة الأتواب التي عدّلتها التسويات. */
export async function reverseInvoiceRevisions(db: PoolClient, companyId: string, userId: string, invoiceId: string, invoiceNo: string): Promise<void> {
  const revs = (await db.query<{ id: string; entry_id: string | null; revision_no: number }>(
    `SELECT id, entry_id, revision_no FROM external_service_invoice_revisions WHERE company_id=$1 AND invoice_id=$2 ORDER BY revision_no`, [companyId, invoiceId])).rows;
  for (const r of revs) {
    if (r.entry_id) await reverseJournalBySource(db, {
      companyId, originalSourceType: 'EXTERNAL_JOB_FEE_ADJUSTMENT', originalSourceId: r.id,
      reversalSourceType: 'EXTERNAL_JOB_FEE_REVERSAL', reversalSourceId: r.id, description: `عكس تسوية فاتورة خدمات مصنعية ${invoiceNo} (تعديل ${r.revision_no})`, userId,
    });
    const adjs = (await db.query<{ id: string; roll_id: string; delta_stock: string; delta_per_m: string }>(
      `SELECT id, roll_id, delta_stock, delta_per_m FROM external_service_cost_load_adjustments WHERE company_id=$1 AND revision_id=$2 AND reversed_at IS NULL`, [companyId, r.id])).rows;
    for (const a of adjs) {
      if (Number(a.delta_stock) !== 0) await db.query('UPDATE fabric_rolls SET unit_cost=GREATEST(0, COALESCE(unit_cost,0)-$3), updated_at=now() WHERE id=$1 AND company_id=$2', [a.roll_id, companyId, Number(a.delta_per_m)]);
      await db.query('UPDATE external_service_cost_load_adjustments SET reversed_at=now() WHERE id=$1', [a.id]);
    }
  }
}

/** سياق نافذة التعديل: البنود بخاماتها وألوانها وكمياتها الفعلية والمحتسبة، والخدمات المتاحة، ورقم التعديل الحالي. */
export async function getInvoiceEditContext(db: PoolClient | import('pg').Pool, companyId: string, invoiceId: string) {
  const inv = (await db.query(
    `SELECT i.id, i.invoice_no, i.source, i.status, i.revision_no, i.supplier_id, s.name AS supplier_name, i.supplier_invoice_no, i.supplier_invoice_date::text AS supplier_invoice_date, i.currency_code,
            COALESCE(i.subtotal,i.total)::float AS subtotal, i.discount_type, i.discount_value::float AS discount_value, COALESCE(i.discount_amount,0)::float AS discount_amount,
            i.tax_type, i.tax_value::float AS tax_value, COALESCE(i.tax_amount,0)::float AS tax_amount, i.total::float AS total, i.notes
       FROM external_service_invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.id=$1 AND i.company_id=$2`, [invoiceId, companyId])).rows[0];
  if (!inv) fail('الفاتورة غير موجودة', 'NOT_FOUND');
  const SC = `rl.company_id=b.company_id AND rl.job_id=b.job_id AND (b.batch_id IS NULL OR rl.batch_id=b.batch_id) AND (b.fabric_item_id IS NULL OR fr.item_id=b.fabric_item_id)`;
  const RF = `external_job_return_lines rl JOIN fabric_rolls fr ON fr.id=rl.result_roll_id AND fr.company_id=rl.company_id`;
  const billing = (await db.query(
    `SELECT b.id, 'BILLING' AS kind, j.job_no, bt.dye_paper_no, fi.name AS fabric_name, fi.design_code, fi.internal_code,
            COALESCE((SELECT string_agg(DISTINCT fc.name_ar, '، ') FROM ${RF} LEFT JOIN fabric_colors fc ON fc.id=fr.color_id WHERE ${SC}), '') AS colors,
            COALESCE((SELECT string_agg(DISTINCT fc.color_code, '، ') FROM ${RF} LEFT JOIN fabric_colors fc ON fc.id=fr.color_id WHERE ${SC}), '') AS color_codes,
            (SELECT count(*)::int FROM ${RF} WHERE ${SC}) AS physical_rolls,
            (SELECT COALESCE(sum(rl.length_m),0)::float FROM ${RF} WHERE ${SC}) AS physical_meters,
            (SELECT COALESCE(sum(rl.weight_kg),0)::float FROM ${RF} WHERE ${SC}) AS physical_kg,
            COALESCE(b.approved_service_id, js.service_id) AS service_id, COALESCE(ap.name, js.name) AS service_name, js.name AS received_service_name,
            b.pricing_unit, b.received_qty::float AS received_qty, b.accepted_qty::float AS accepted_qty, b.billable_qty::float AS billable_qty,
            COALESCE(b.unit_price,0)::float AS unit_price, COALESCE(b.total,0)::float AS total, (b.invoice_excluded_at IS NULL) AS active, b.invoice_excluded_reason AS cancel_reason,
            b.origin, b.scope_type, b.added_reason, b.roll_count_selected,
            (SELECT string_agg(DISTINCT r.barcode, '، ' ORDER BY r.barcode) FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id WHERE br.billing_line_id=b.id) AS selected_barcodes,
            (SELECT string_agg(DISTINCT fc.name_ar, '، ') FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id LEFT JOIN fabric_colors fc ON fc.id=r.color_id WHERE br.billing_line_id=b.id) AS selected_colors
       FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id LEFT JOIN fabric_items fi ON fi.id=b.fabric_item_id LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id
      WHERE b.company_id=$1 AND b.invoice_id=$2 ORDER BY j.job_no, fi.name, js.name`, [companyId, invoiceId])).rows;
  const direct = (await db.query(
    `SELECT d.id, 'DIRECT' AS kind, d.service_id, p.name AS service_name, d.description, d.quantity::float AS billable_qty, d.pricing_unit, d.unit_price::float AS unit_price, d.total::float AS total, (d.cancelled_at IS NULL) AS active, d.cancel_reason
       FROM external_service_direct_lines d JOIN external_job_preparation_types p ON p.id=d.service_id WHERE d.company_id=$1 AND d.invoice_id=$2 ORDER BY d.id`, [companyId, invoiceId])).rows;
  const extra = (await db.query(
    `SELECT e.id, 'EXTRA' AS kind, e.service_id, p.name AS service_name, e.description, e.quantity::float AS billable_qty, e.pricing_unit, e.unit_price::float AS unit_price, e.total::float AS total, (e.cancelled_at IS NULL) AS active, e.cancel_reason
       FROM external_service_invoice_extra_lines e JOIN external_job_preparation_types p ON p.id=e.service_id WHERE e.company_id=$1 AND e.invoice_id=$2 ORDER BY e.created_at, e.id`, [companyId, invoiceId])).rows;
  const services = (await db.query('SELECT id, name FROM external_job_preparation_types WHERE company_id=$1 AND is_active ORDER BY sort_order, name', [companyId])).rows;
  return { invoice: inv, lines: [...billing, ...direct, ...extra], services };
}

/** سجل عمليات الفاتورة: التعديلات (من/متى/السبب/قبل وبعد) والقيود المرتبطة بها. */
export async function listInvoiceRevisions(db: PoolClient | import('pg').Pool, companyId: string, invoiceId: string) {
  const inv = (await db.query(`SELECT id, invoice_no, status, revision_no, currency_code FROM external_service_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId])).rows[0];
  if (!inv) fail('الفاتورة غير موجودة', 'NOT_FOUND');
  const revisions = (await db.query(
    `SELECT r.id, r.revision_no, r.reason, r.created_at::text AS created_at, COALESCE(u.full_name,u.username) AS by_user, r.currency_code,
            r.total_before::float AS total_before, r.total_after::float AS total_after, r.subtotal_before::float AS subtotal_before, r.subtotal_after::float AS subtotal_after,
            r.before_state, r.after_state, r.effects, je.entry_no, je.entry_date::text AS entry_date
       FROM external_service_invoice_revisions r LEFT JOIN users u ON u.id=r.created_by LEFT JOIN journal_entries je ON je.id=r.entry_id
      WHERE r.company_id=$1 AND r.invoice_id=$2 ORDER BY r.revision_no`, [companyId, invoiceId])).rows;
  const entries = (await db.query(
    `SELECT je.entry_no, je.entry_date::text AS entry_date, je.source_type, je.description,
            COALESCE((SELECT sum(jl.credit - jl.debit) FROM journal_lines jl WHERE jl.entry_id=je.id AND jl.party_type='SUPPLIER'),0)::float AS supplier_credit
       FROM journal_entries je
      WHERE je.company_id=$1 AND ((je.source_type IN ('EXTERNAL_JOB_FEE','EXTERNAL_JOB_FEE_REVERSAL') AND je.source_id=$2)
         OR (je.source_type IN ('EXTERNAL_JOB_FEE_ADJUSTMENT','EXTERNAL_JOB_FEE_REVERSAL') AND je.source_id IN (SELECT id FROM external_service_invoice_revisions WHERE invoice_id=$2)))
      ORDER BY je.created_at`, [companyId, invoiceId])).rows;
  return { invoice: inv, revisions, entries };
}
