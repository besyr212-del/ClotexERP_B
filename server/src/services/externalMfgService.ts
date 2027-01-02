import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { assertMovementDateNotFuture, BUSINESS_TZ, todayYmd } from '../utils/businessDate.js';
import { createHash } from 'node:crypto';
import { enforcedBranchPricingCurrency, resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { createReturnedRoll } from './externalReturnRoll.js';
import { collectBarcodeConflicts, barcodeConflictError } from '../utils/rollHelpers.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { insertAuditLog } from './auditLogService.js';
import { postExternalServiceInvoiceToGl, reverseExternalServiceInvoiceGl, reverseJournalBySource } from './glPostingService.js';
import { reverseInvoiceRevisions } from './externalServiceInvoiceRevision.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

type Db = Pick<PoolClient, 'query'>;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

/**
 * تاريخ مستند الاستلام، وهو التاريخ المقترح لفاتورة المورد: تاريخ الحركة إن عُدِّل يدوياً على الإرسالية،
 * وإلا يوم الاستلام بتوقيت العمل، وإلا تاريخ الإرسال (الأسماء المستعارة: b بند، bt دفعة، j مصنعية).
 */
const RECEIPT_DATE_SQL = `COALESCE(
  (SELECT sl.movement_date FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id AND sl.movement_date <> sl.created_at::date ORDER BY sl.created_at LIMIT 1),
  (bt.received_at AT TIME ZONE '${BUSINESS_TZ.replace(/'/g, '')}')::date, j.sent_date)::text`;

/** يرفض رقم فاتورة مورد مسجّلاً مسبقاً، ويسمّي الفاتورة القائمة ليعرف المستخدم أين يراجعها. القيد الفريد في القاعدة يبقى الحارس الأخير. */
export async function assertSupplierInvoiceNoFree(db: PoolClient, companyId: string, supplierId: string, supplierInvoiceNo: string, currency: string, exceptInvoiceId?: string): Promise<void> {
  const dup = (await db.query<{ invoice_no: string; d: string | null; total: string; receipts: string | null }>(
    `SELECT x.invoice_no, x.supplier_invoice_date::text AS d, x.total::text AS total,
            (SELECT string_agg(DISTINCT sl.slip_no, '، ') FROM external_service_billing_lines b JOIN intake_dispatch_slips sl ON sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id
              WHERE b.invoice_id=x.id AND b.company_id=x.company_id) AS receipts
       FROM external_service_invoices x
      WHERE x.company_id=$1 AND x.supplier_id=$2 AND lower(x.supplier_invoice_no)=lower($3) AND x.currency_code=$4 AND x.status='POSTED' AND ($5::uuid IS NULL OR x.id<>$5::uuid) LIMIT 1`,
    [companyId, supplierId, supplierInvoiceNo, currency, exceptInvoiceId ?? null])).rows[0];
  if (!dup) return;
  const total = Number(dup.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  fail(`رقم فاتورة المورد «${supplierInvoiceNo}» مسجّل مسبقاً لهذا المورد في الفاتورة ${dup.invoice_no}${dup.d ? ` بتاريخ ${dup.d}` : ''} بمبلغ ${total} ${currency}${dup.receipts ? ` (استلام ${dup.receipts})` : ''}. إن كانت الفاتورة نفسها فلا تُسجَّل مرة ثانية. وإن كانت فاتورة أخرى فاكتب رقمها الصحيح.`, 'DUPLICATE');
}
const uuid = z.string().uuid();
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const ZERO = '00000000-0000-0000-0000-000000000000';
export const PRICING_UNITS = ['METER', 'KG', 'ROLL', 'FIXED'] as const;
export const BILLING_BASES = ['SENT', 'RECEIVED', 'ACCEPTED', 'AGREED'] as const;
export type PricingUnit = (typeof PRICING_UNITS)[number];
/** وحدات سعر المورد: السن = سعر السن × عدد السن (للإرسالية والخامة) = مصنعية المتر؛ لا تُستعمل كوحدة بند فوترة. */
export const PRICE_UNITS = [...PRICING_UNITS, 'TOOTH'] as const;
export type PriceUnit = (typeof PRICE_UNITS)[number];
export type BillingBasis = (typeof BILLING_BASES)[number];

/**
 * ربط موردي المصنعية الخارجية بالخدمات والأسعار والاستلام والفوترة.
 * يبني على النظام الحالي ولا يكرّره: دليل الموردين (suppliers)، دليل الخدمات = أنواع التجهيز (external_job_preparation_types)،
 * الإرسال/الاستلام على دفعات (external_jobs و external_job_return_*)، وقيود GL الحالية للأجرة (EXTERNAL_JOB_FEE).
 */

// ───────────── تصنيفات الموردين ─────────────
export async function listSupplierCategories(db: Db, companyId: string, includeInactive = false) {
  return (await db.query(`SELECT id, name, is_active, sort_order, domain FROM supplier_categories WHERE company_id=$1 ${includeInactive ? '' : 'AND is_active'} ORDER BY sort_order, name`, [companyId])).rows;
}
export async function saveSupplierCategory(db: Db, companyId: string, raw: unknown) {
  const i = z.object({ id: uuid.optional(), name: z.string().trim().min(1).max(100), isActive: z.boolean().optional(), sortOrder: z.number().int().min(0).max(9999).optional(), domain: z.enum(['FABRIC', 'YARN', 'BOTH']).optional() }).strict().parse(raw);
  const dup = await db.query('SELECT id FROM supplier_categories WHERE company_id=$1 AND lower(name)=lower($2) AND ($3::uuid IS NULL OR id<>$3)', [companyId, i.name, i.id ?? null]);
  if (dup.rows.length) fail('يوجد تصنيف بنفس الاسم', 'DUPLICATE');
  if (i.id) {
    const r = await db.query('UPDATE supplier_categories SET name=$3, is_active=COALESCE($4,is_active), sort_order=COALESCE($5,sort_order), domain=COALESCE($6,domain) WHERE id=$1 AND company_id=$2 RETURNING id, name, is_active, sort_order, domain', [i.id, companyId, i.name, i.isActive ?? null, i.sortOrder ?? null, i.domain ?? null]);
    if (!r.rows.length) fail('التصنيف غير موجود', 'NOT_FOUND');
    return r.rows[0];
  }
  return (await db.query('INSERT INTO supplier_categories (company_id, name, sort_order, domain) VALUES ($1,$2,$3,$4) RETURNING id, name, is_active, sort_order, domain', [companyId, i.name, i.sortOrder ?? 100, i.domain ?? 'FABRIC'])).rows[0];
}

export async function assertSupplier(db: Db, companyId: string, supplierId: string) {
  const s = (await db.query('SELECT id, name, is_active, is_processing_party FROM suppliers WHERE id=$1 AND company_id=$2', [supplierId, companyId])).rows[0];
  if (!s) fail('المورد غير موجود', 'NOT_FOUND');
  return s as { id: string; name: string; is_active: boolean; is_processing_party: boolean };
}

/** تصنيفات المورد (واحد أو أكثر). أي تصنيف يجعله «جهة تجهيز» بالعلم الحالي دون المساس بحسابه المحاسبي أو بكونه مورد بضائع. */
export async function setSupplierCategories(db: Db, companyId: string, supplierId: string, categoryIds: string[]) {
  await assertSupplier(db, companyId, supplierId);
  const ids = [...new Set(categoryIds)];
  if (ids.length) {
    const ok = await db.query('SELECT id FROM supplier_categories WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, ids]);
    if (ok.rows.length !== ids.length) fail('تصنيف غير صالح');
  }
  await db.query('DELETE FROM supplier_category_links WHERE supplier_id=$1 AND company_id=$2', [supplierId, companyId]);
  for (const id of ids) await db.query('INSERT INTO supplier_category_links (supplier_id, category_id, company_id) VALUES ($1,$2,$3)', [supplierId, id, companyId]);
  if (ids.length) await db.query('UPDATE suppliers SET is_processing_party=true WHERE id=$1 AND company_id=$2 AND NOT is_processing_party', [supplierId, companyId]);
}

// ───────────── خدمات المورد (دليل الخدمات = أنواع التجهيز) ─────────────
export async function listSupplierServices(db: Db, companyId: string, supplierId: string, activeOnly = false) {
  return (await db.query(
    `SELECT l.service_id, p.name, p.code, p.domain, p.is_active AS catalog_active, l.is_active AS linked_active, l.added_at
       FROM supplier_external_services l JOIN external_job_preparation_types p ON p.id=l.service_id AND p.company_id=l.company_id
      WHERE l.company_id=$1 AND l.supplier_id=$2 ${activeOnly ? 'AND l.is_active AND p.is_active' : ''} ORDER BY p.sort_order, p.name`, [companyId, supplierId])).rows;
}
/** ربط/إيقاف خدمات المورد. لا حذف: الإيقاف يُبقي العمليات التاريخية. إضافة خدمة لا تعدّل إرساليات سابقة. */
export async function setSupplierServices(db: Db, companyId: string, userId: string, supplierId: string, items: Array<{ serviceId: string; isActive: boolean }>) {
  await assertSupplier(db, companyId, supplierId);
  for (const it of items) {
    const p = await db.query('SELECT 1 FROM external_job_preparation_types WHERE id=$1 AND company_id=$2', [it.serviceId, companyId]);
    if (!p.rows.length) fail('الخدمة غير موجودة بالدليل', 'NOT_FOUND');
    await db.query(
      `INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active, added_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (supplier_id, service_id) DO UPDATE SET is_active=EXCLUDED.is_active`, [companyId, supplierId, it.serviceId, it.isActive, userId]);
  }
  if (items.some((i) => i.isActive)) await db.query('UPDATE suppliers SET is_processing_party=true WHERE id=$1 AND company_id=$2 AND NOT is_processing_party', [supplierId, companyId]);
}

// ───────────── أسعار خدمات المورد ─────────────
const priceInput = z.object({
  serviceId: uuid, fabricItemId: uuid.nullable().optional(), unitPrice: z.coerce.number().min(0).max(1e9), currencyCode: z.string().trim().min(2).max(8),
  pricingUnit: z.enum(PRICE_UNITS), billingBasis: z.enum(BILLING_BASES).default('RECEIVED'), effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), notes: z.string().max(500).nullable().optional(),
}).strict();
/** يمنع التسعير بعملة غير عملة الفرع الملزِمة (مصر = الجنيه فقط). */
export async function assertBranchPricingCurrency(db: Db, companyId: string, currencyCode: string) {
  const row = (await db.query('SELECT code, name, default_currency_code FROM companies WHERE id=$1', [companyId])).rows[0];
  const enforced = enforcedBranchPricingCurrency(row);
  if (enforced && currencyCode.toUpperCase() !== enforced) fail(`التسعير في هذا الفرع بعملة ${enforced} فقط`);
}
/** سعر جديد (سجل append-only: لا تعديل لسعر سابق). لا يمسّ فواتير أو بنود معتمدة سابقاً. */
export async function addSupplierPrice(db: Db, companyId: string, userId: string, supplierId: string, raw: unknown) {
  const i = priceInput.parse(raw);
  await assertSupplier(db, companyId, supplierId);
  const link = await db.query('SELECT 1 FROM supplier_external_services WHERE supplier_id=$1 AND service_id=$2 AND company_id=$3', [supplierId, i.serviceId, companyId]);
  if (!link.rows.length) fail('الخدمة غير مرتبطة بهذا المورد');
  const cur = i.currencyCode.toUpperCase();
  await assertBranchPricingCurrency(db, companyId, cur);
  if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [cur])).rows.length) fail('العملة غير موجودة');
  if (i.fabricItemId && !(await db.query('SELECT 1 FROM fabric_items WHERE id=$1 AND company_id=$2', [i.fabricItemId, companyId])).rows.length) fail('الخامة غير موجودة', 'NOT_FOUND');
  return (await db.query(
    `INSERT INTO supplier_service_prices (company_id, supplier_id, service_id, fabric_item_id, unit_price, currency_code, pricing_unit, billing_basis, effective_from, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::date, current_date),$10,$11) RETURNING id`,
    [companyId, supplierId, i.serviceId, i.fabricItemId ?? null, i.unitPrice, cur, i.pricingUnit, i.billingBasis, i.effectiveFrom ?? null, i.notes ?? null, userId])).rows[0];
}
export async function listSupplierPrices(db: Db, companyId: string, supplierId: string) {
  const base = `SELECT x.id, x.service_id, p.name AS service_name, x.fabric_item_id, i.name AS item_name, i.internal_code AS item_code, x.unit_price::float AS unit_price, x.currency_code, x.pricing_unit, x.billing_basis, x.effective_from::text AS effective_from, x.notes, COALESCE(u.full_name,u.username) AS by, x.created_at::text AS created_at
     FROM supplier_service_prices x JOIN external_job_preparation_types p ON p.id=x.service_id LEFT JOIN fabric_items i ON i.id=x.fabric_item_id LEFT JOIN users u ON u.id=x.created_by
    WHERE x.company_id=$1 AND x.supplier_id=$2`;
  const history = (await db.query(`${base} ORDER BY p.name, x.effective_from DESC, x.created_at DESC LIMIT 500`, [companyId, supplierId])).rows;
  const current = (await db.query(
    `SELECT DISTINCT ON (x.service_id, COALESCE(x.fabric_item_id, '${ZERO}'::uuid)) * FROM (${base} AND x.effective_from <= current_date) x ORDER BY x.service_id, COALESCE(x.fabric_item_id, '${ZERO}'::uuid), x.effective_from DESC, x.created_at DESC`, [companyId, supplierId])).rows;
  return { current, history };
}
/** السعر الساري المقترح: الخاص بالخامة ثم العام للخدمة (الأحدث بتاريخ سريان <= التاريخ). */
export async function resolveSupplierPrice(db: Db, companyId: string, supplierId: string, serviceId: string, itemId: string | null, onDate?: string) {
  const r = (await db.query(
    `SELECT unit_price::float AS unit_price, currency_code, pricing_unit, billing_basis, fabric_item_id FROM supplier_service_prices
      WHERE company_id=$1 AND supplier_id=$2 AND service_id=$3 AND effective_from <= COALESCE($5::date, current_date) AND (fabric_item_id IS NULL OR fabric_item_id=$4::uuid)
      ORDER BY (fabric_item_id IS NOT NULL) DESC, effective_from DESC, created_at DESC LIMIT 1`, [companyId, supplierId, serviceId, itemId, onDate ?? null])).rows[0];
  return r ? { unitPrice: Number(r.unit_price), currencyCode: String(r.currency_code), pricingUnit: r.pricing_unit as PriceUnit, billingBasis: r.billing_basis as BillingBasis, itemSpecific: r.fabric_item_id != null } : null;
}

// ───────────── خدمات الإرسالية (من خدمات المورد فقط) ─────────────
export const jobServiceInput = z.object({
  serviceId: uuid.optional(), name: z.string().trim().min(1).max(2000).optional(),
  quantity: z.coerce.number().finite().positive().max(999999999), basis: z.enum(['METER', 'KG', 'FIXED', 'ROLL']),
  scopeType: z.enum(['JOB', 'ITEM', 'ROLLS']).default('JOB'), scopeItemId: uuid.nullable().optional(), scopeLineIds: z.array(uuid).max(500).optional(), scopeRollIds: z.array(uuid).max(500).optional(),
}).strict();
export type JobServiceInput = z.infer<typeof jobServiceInput>;

/** عند اختيار المورد لا تُقبل إلا خدماته الفعّالة؛ المورد بلا خدمات مرتبطة (بيانات قديمة) يبقى على السلوك السابق. */
export async function normalizeJobServices(db: Db, companyId: string, supplierId: string, services: JobServiceInput[], opts: { yarnJob?: boolean } = {}) {
  const linked = await listSupplierServices(db, companyId, supplierId, true);
  const out: Array<Omit<JobServiceInput, 'serviceId' | 'name'> & { name: string; serviceId: string | null }> = [];
  for (const s of services) {
    if (s.serviceId) {
      const l = linked.find((x) => x.service_id === s.serviceId);
      if (!l) fail('الخدمة غير مرتبطة بالمورد أو موقوفة؛ اختر من خدمات المورد', 'VALIDATION');
      if (l!.domain === 'YARN' && !opts.yarnJob) fail('هذه الخدمة خاصة بالخيوط ولا تُستخدم في مصنعية الأقمشة (مخزون الأقمشة منفصل عن الخيوط)', 'VALIDATION');
      out.push({ ...s, serviceId: s.serviceId, name: String(l!.name) });
    } else {
      if (linked.length) fail('اختر الخدمة من خدمات المورد المرتبطة به', 'VALIDATION');
      out.push({ ...s, serviceId: null, name: s.name ?? 'مصنعية' });
    }
    if (s.scopeType === 'ITEM' && !s.scopeItemId) fail('حدّد الخامة لنطاق الخدمة');
    if (s.scopeType === 'ROLLS' && !s.scopeLineIds?.length && !s.scopeRollIds?.length) fail('حدّد الأتواب لنطاق الخدمة');
  }
  return out;
}
export async function insertJobServices(db: Db, companyId: string, jobId: string, list: Awaited<ReturnType<typeof normalizeJobServices>>, opts: { addedAtReceipt?: boolean; reason?: string } = {}) {
  const ids: string[] = [];
  for (const s of list) {
    const r = await db.query(
      `INSERT INTO external_job_services (company_id, job_id, name, quantity, basis, service_id, scope_type, scope_item_id, added_at_receipt, added_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [companyId, jobId, s.name, s.quantity, s.basis, s.serviceId, s.scopeType, s.scopeType === 'ITEM' ? s.scopeItemId ?? null : null, !!opts.addedAtReceipt, opts.reason ?? null]);
    const id = r.rows[0].id as string; ids.push(id);
    if (s.scopeType === 'ROLLS') {
      const fromRolls = s.scopeRollIds?.length ? (await db.query('SELECT id FROM external_job_lines WHERE job_id=$1 AND company_id=$2 AND roll_id = ANY($3::uuid[])', [jobId, companyId, s.scopeRollIds])).rows.map((x) => x.id as string) : [];
      for (const lineId of new Set([...(s.scopeLineIds ?? []), ...fromRolls])) {
      const ok = await db.query('SELECT 1 FROM external_job_lines WHERE id=$1 AND job_id=$2 AND company_id=$3', [lineId, jobId, companyId]);
      if (!ok.rows.length) fail('توب النطاق ليس ضمن الإرسالية');
      await db.query('INSERT INTO external_job_service_rolls (service_id, source_line_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, lineId]);
      }
    }
  }
  return ids;
}
/** حارس ازدواج المسارين: لا يُسعَّر ولا تُرحَّل أجرة مهمة عبر المسار القديم بعد بدء فوترتها بالمسار الجديد. */
export async function assertNoServiceBilling(db: Db, companyId: string, jobId: string) {
  const r = await db.query<{ invoice_no: string | null }>(
    `SELECT esi.invoice_no
       FROM external_service_billing_lines bl
       LEFT JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
      WHERE bl.company_id = $1 AND bl.job_id = $2 AND bl.status IN ('PRICED', 'INVOICED')
      LIMIT 1`,
    [companyId, jobId],
  );
  if (r.rows.length) {
    const invNo = r.rows[0].invoice_no;
    fail(
      invNo
        ? `هذه المهمة مفوترة ومُرحّلة ضمن مركز الفوترة الموحد (${invNo})؛ لا يُسعَّر ولا تُرحَّل أجرتها بالمسار القديم`
        : 'بدأت فوترة هذه المهمة من مركز فواتير وتسعير المصنعية الخارجية الموحد (XI...)؛ لا يُسعَّر ولا تُرحَّل أجرتها بالمسار القديم',
      'CONFLICT',
    );
  }
}

// ───────────── إعداد الفرع ─────────────
export async function getLegacyReceiptEnabled(db: Db, companyId: string): Promise<boolean> {
  return !!(await db.query('SELECT legacy_receipt_enabled FROM external_mfg_settings WHERE company_id=$1', [companyId])).rows[0]?.legacy_receipt_enabled;
}
export async function setLegacyReceiptEnabled(db: Db, companyId: string, userId: string, enabled: boolean) {
  await db.query(`INSERT INTO external_mfg_settings (company_id, legacy_receipt_enabled, updated_by) VALUES ($1,$2,$3)
    ON CONFLICT (company_id) DO UPDATE SET legacy_receipt_enabled=EXCLUDED.legacy_receipt_enabled, updated_by=EXCLUDED.updated_by, updated_at=now()`, [companyId, enabled, userId]);
}

// ───────────── استلام مصنعية من البرنامج القديم (بلا إرسالية سابقة) ─────────────
const amountS = z.coerce.number().finite().positive().max(999999999);
const attachmentS = z.string().max(1000).refine((v) => /^https:\/\//i.test(v) || /^\/uploads\//.test(v), 'رابط مرفق غير صالح');
const legacySchema = z.object({
  requestId: uuid, supplierId: uuid, serviceIds: z.array(uuid).max(30).default([]),
  /** خدمات غير مصنّفة يكتبها المستلم يدوياً: تُقيَّد بدليل الخدمات وتُربط بهذه المصبغة. */
  newServices: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  legacyDispatchNo: z.string().trim().max(100).nullable().optional(), supplierReceiptNo: z.string().trim().min(1).max(100),
  notes: z.string().trim().max(2000).optional(), attachments: z.array(attachmentS).max(10).default([]),
  billingStatus: z.enum(['UNBILLED', 'PARTIAL', 'FULL', 'UNKNOWN']).default('UNKNOWN'), billingNote: z.string().trim().max(500).nullable().optional(),
  destinationWarehouseId: uuid, destinationLocationId: uuid.nullable().optional(),
  lines: z.array(z.object({
    itemId: uuid, variantId: uuid.nullable().optional(), lengthM: amountS, weightKg: amountS.nullable().optional(), barcode: z.string().trim().min(1).max(200).optional(), lotNo: z.string().trim().max(120).nullable().optional(), entryBasis: z.enum(['LENGTH', 'WEIGHT']).default('LENGTH'),
    colorId: uuid.nullable().optional(), colorName: z.string().trim().max(200).optional(), colorCode: z.string().trim().max(100).optional(),
    widthCm: amountS.nullable().optional(), gsm: amountS.nullable().optional(), defective: z.boolean().default(false), defectReason: z.enum(['DYE_HOUSE', 'INTERNAL_KNITTING', 'OTHER']).optional(),
    responsibleParty: z.string().trim().max(2000).optional(), notes: z.string().trim().max(2000).optional(), serviceIds: z.array(uuid).max(30).optional(),
  }).strict()).min(1).max(500),
}).strict();

/**
 * يُنشئ مرجعاً داخلياً (LX…) ويستلم الأتواب مباشرة: لا إرسالية خروج ولا حركة خروج وهمية ولا خصم من المخزون الحالي،
 * ولا يُحتسب خيسان أو متبقٍّ لدى المورد (لا بيانات إرسال). الاستلام المخزني يُعدّ منتهياً فتظهر خدماته للمحاسب للتسعير.
 */
export async function createLegacyReceipt(db: PoolClient, companyId: string, userId: string, raw: unknown) {
  const input = legacySchema.parse(raw);
  if (!(await getLegacyReceiptEnabled(db, companyId))) fail('استلام المصنعية من البرنامج القديم غير مفعّل لهذا الفرع', 'FORBIDDEN');
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [companyId + ':' + input.requestId]);
  const prior = (await db.query('SELECT b.id, b.request_hash, b.job_id, j.job_no FROM external_job_return_batches b JOIN external_jobs j ON j.id=b.job_id WHERE b.company_id=$1 AND b.request_id=$2', [companyId, input.requestId])).rows[0];
  if (prior) { if (prior.request_hash !== hash) fail('رقم الطلب مستخدم بمحتوى مختلف', 'DUPLICATE'); const pr = (await db.query('SELECT result_roll_id FROM external_job_return_lines WHERE batch_id=$1 AND company_id=$2', [prior.id, companyId])).rows.map((x) => x.result_roll_id as string); return { jobId: prior.job_id as string, jobNo: prior.job_no as string, batchId: prior.id as string, duplicate: true, rollIds: pr }; }
  const sup = await assertSupplier(db, companyId, input.supplierId);
  if (!sup.is_active) fail('المورد غير نشط');
  { const clash = await collectBarcodeConflicts(db, companyId, userId, input.lines.map((l) => l.barcode)); if (clash.length) throw barcodeConflictError(clash); }
  // الخدمات اليدوية: نفس الاسم موجود بالدليل ⇒ يُستعمل ويُربط؛ وإلا يُنشأ ويُربط بالمصبغة (لا يمسّ مورداً آخر).
  const typed: string[] = [];
  for (const nm of [...new Set(input.newServices.map((n) => n.trim()))]) {
    let cat = (await db.query('SELECT id, domain FROM external_job_preparation_types WHERE company_id=$1 AND lower(name)=lower($2)', [companyId, nm])).rows[0];
    if (cat && cat.domain === 'YARN') fail(`الخدمة «${nm}» خاصة بالخيوط`);
    if (!cat) cat = (await db.query(`INSERT INTO external_job_preparation_types (company_id, name, sort_order, domain) VALUES ($1,$2,100,'FABRIC') RETURNING id, domain`, [companyId, nm])).rows[0];
    await db.query(`INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active, added_by) VALUES ($1,$2,$3,true,$4)
      ON CONFLICT (supplier_id, service_id) DO UPDATE SET is_active=true`, [companyId, input.supplierId, cat.id, userId]);
    typed.push(cat.id as string);
  }
  input.serviceIds = [...new Set([...input.serviceIds, ...typed])];
  if (!input.serviceIds.length) fail('اختر خدمة واحدة على الأقل أو اكتب خدمة جديدة');
  const linked = await listSupplierServices(db, companyId, input.supplierId, true);
  if (new Set(input.serviceIds).size !== input.serviceIds.length) fail('تكرار الخدمة');
  for (const id of input.serviceIds) if (!linked.some((l) => l.service_id === id)) fail('الخدمة غير مرتبطة بالمورد أو موقوفة');
  const wh = await db.query('SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2 AND is_active=true', [input.destinationWarehouseId, companyId]);
  if (!wh.rows.length) fail('المستودع غير صالح');
  if (input.destinationLocationId && !(await db.query('SELECT 1 FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3 AND is_active=true', [input.destinationLocationId, input.destinationWarehouseId, companyId])).rows.length) fail('موقع التخزين غير صالح');

  const jobNo = await generateSequentialDocumentNo(db, companyId, 'LEGACY_EXTERNAL_RECEIPT');
  // استلام بالكيلو: كل الأتواب بالوزن أو كلها بالأمتار (لا خلط). lengthM بالأتواب الوزنية = الكغ نفسها.
  const kgCount = input.lines.filter((l) => l.entryBasis === 'WEIGHT').length;
  if (kgCount && kgCount !== input.lines.length) fail('لا يمكن خلط أتواب بالأمتار وأتواب بالوزن (كيلو) في استلام واحد');
  const qtyUnit = kgCount ? 'KG' : 'M';
  const totalM = round3(input.lines.reduce((n, l) => n + l.lengthM, 0));
  const job = (await db.query(
    `INSERT INTO external_jobs (company_id, job_no, supplier_id, sent_date, notes, document_status, job_kind, preparation_type_id, created_by_user_id, legacy_dispatch_no, legacy_billing_status, legacy_billing_note, inventory_completed_at, inventory_completed_by, qty_unit)
     VALUES ($1,$2,$3,current_date,$4,'CONFIRMED','LEGACY_RECEIPT',$5,$6,$7,$8,$9,now(),$6,$10) RETURNING id`,
    [companyId, jobNo, input.supplierId, input.notes || null, input.serviceIds[0], userId, input.legacyDispatchNo || null, input.billingStatus, input.billingNote || null, qtyUnit])).rows[0];
  const svcRows = await normalizeJobServices(db, companyId, input.supplierId, input.serviceIds.map((serviceId) => ({ serviceId, quantity: totalM, basis: (qtyUnit === 'KG' ? 'KG' : 'METER') as 'KG' | 'METER', scopeType: 'JOB' as const })));
  const jobServiceIds = await insertJobServices(db, companyId, job.id, svcRows);
  const byCatalog = new Map(input.serviceIds.map((id, i) => [id, jobServiceIds[i]]));
  const batch = (await db.query(
    `INSERT INTO external_job_return_batches (company_id, job_id, request_id, request_hash, dye_paper_no, notes, attachments, received_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [companyId, job.id, input.requestId, hash, input.supplierReceiptNo, input.notes || null, JSON.stringify(input.attachments), userId])).rows[0];
  const newRollIds: string[] = [];
  for (const [lineIndex, l] of input.lines.entries()) {
    const lineSvc = l.serviceIds ?? input.serviceIds;
    for (const sid of lineSvc) if (!byCatalog.has(sid)) fail('خدمة التوب ليست ضمن خدمات الاستلام');
    // نفس منطق الاستلام التفصيلي الحالي تماماً (باركود/جودة/لون/خامة/مستودع/حركة)، لكن بلا سطر إرسال أصل ولا خصم.
    const made = await createReturnedRoll(db, { lineNo: lineIndex + 1, companyId, userId, jobId: job.id, jobNo, supplierId: input.supplierId, batchId: batch.id, warehouseId: input.destinationWarehouseId, locationId: input.destinationLocationId || null,
      itemId: l.itemId, variantId: l.variantId ?? null, colorId: l.colorId ?? null, colorName: l.colorName, colorCode: l.colorCode, barcode: l.barcode, lotNo: l.lotNo ?? null, entryBasis: l.entryBasis, lengthM: l.lengthM, weightKg: l.weightKg ?? null,
      widthCm: l.widthCm ?? null, gsm: l.gsm ?? null, unitCost: null, currency: null, defective: l.defective, defectReason: l.defectReason, responsibleParty: l.responsibleParty, notes: l.notes, source: null });
    newRollIds.push(made.rollId);
    for (const sid of new Set(lineSvc)) await db.query('INSERT INTO external_job_return_line_services (return_line_id, service_id) VALUES ($1,$2)', [made.returnLineId, byCatalog.get(sid)]);
  }
  for (const jsId of jobServiceIds) await db.query('INSERT INTO external_job_return_services (batch_id, service_id) VALUES ($1,$2)', [batch.id, jsId]);
  assertMovementDateNotFuture(input.movementDate);
  await assertPeriodOpen(db, companyId, input.movementDate ?? todayYmd());
  const slipNo = await generateSequentialDocumentNo(db, companyId, 'INTAKE_DISPATCH_SLIP');
  const slip = (await db.query(
    `INSERT INTO intake_dispatch_slips (company_id,intake_operation_id,external_job_id,return_batch_id,slip_no,slip_type,warehouse_id,supplier_id,created_by_user_id,movement_date) VALUES ($1,NULL,$2,$3,$4,'EXTERNAL',$5,$6,$7,COALESCE($8::date,CURRENT_DATE)) RETURNING id`,
    [companyId, job.id, batch.id, slipNo, input.destinationWarehouseId, input.supplierId, userId, input.movementDate ?? null])).rows[0];
  for (const rid of newRollIds) await db.query('INSERT INTO intake_dispatch_slip_lines (slip_id, fabric_roll_id) VALUES ($1,$2)', [slip.id, rid]);
  await recordPartyAuditEvent(db, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: input.supplierId,
    partyName: sup.name,
    action: 'EXTERNAL_JOB_CREATED',
    categoryGroup: 'ADMIN',
    entityType: 'external_job',
    entityId: job.id,
    referenceType: 'EXTERNAL_JOB',
    referenceId: job.id,
    referenceNo: jobNo,
    status: 'CONFIRMED',
    description: `استلام مصنعية قديم رقم ${jobNo} (${newRollIds.length} ثوب — ${totalM} ${qtyUnit === 'KG' ? 'كغ' : 'م'})`,
    after: { jobNo, slipNo, supplierReceiptNo: input.supplierReceiptNo, rolls: newRollIds.length, totalQty: totalM, qtyUnit },
    eventKey: `EJ_CR:${job.id}`,
  });
  return { jobId: job.id as string, jobNo, batchId: batch.id as string, duplicate: false, rollIds: newRollIds };
}

// ───────────── بنود التسعير والفوترة (للمحاسب) ─────────────
interface Grp { kgJob: boolean; jobId: string; supplierId: string; legacyStatus: string | null; svcId: string; svcCatalog: string | null; svcBasis: PricingUnit; itemId: string | null; batchId: string | null; rolls: number; recvM: number; recvKg: number; accM: number; accKg: number; accRolls: number; sentM: number | null; kgMissing: number }
const qtyOf = (unit: PricingUnit, g: Grp) => unit === 'METER' ? { sent: g.sentM, received: g.recvM, accepted: g.accM } : unit === 'KG' ? (g.kgJob ? { sent: g.sentM, received: g.recvM, accepted: g.accM } : { sent: null, received: g.recvKg, accepted: g.accKg }) : unit === 'ROLL' ? { sent: g.rolls, received: g.rolls, accepted: g.accRolls } : { sent: 1, received: 1, accepted: 1 };

/** يزامن بنود الفوترة من الاستلامات التفصيلية: بند لكل (خدمة، خامة، دفعة استلام). البنود المسعّرة/المفوترة لا تُمسّ. */
export async function syncBillingLines(db: Db, companyId: string, scope: { jobId?: string; supplierId?: string } = {}) {
  const branchCurrency = await resolveCompanyDefaultCurrency(db, companyId);
  const rows = (await db.query<Record<string, unknown>>(
    `WITH alloc_rows AS (
       SELECT a.return_line_id,
              GREATEST(
                0::numeric,
                LEAST(
                  a.length_m,
                  l.sent_length_m - COALESCE(
                    SUM(a.length_m) OVER (
                      PARTITION BY a.source_line_id
                      ORDER BY b.received_at ASC, b.id ASC, a.return_line_id ASC, a.id ASC
                      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                    ),
                    0::numeric
                  )
                )
              ) AS capped_sent_m
         FROM external_job_return_allocations a
         JOIN external_job_lines l ON l.id=a.source_line_id AND l.company_id=a.company_id
         JOIN external_job_return_lines rl ON rl.id=a.return_line_id AND rl.company_id=a.company_id
         JOIN external_job_return_batches b ON b.id=rl.batch_id AND b.company_id=rl.company_id
        WHERE a.company_id=$1 AND ($2::uuid IS NULL OR a.job_id=$2)
     ),
     alloc_capped AS (
       SELECT return_line_id, SUM(capped_sent_m)::float AS sent_m
         FROM alloc_rows
        GROUP BY return_line_id
     ),
     exec AS (
       SELECT q.id AS rl_id, q.job_id, q.batch_id, q.length_m::float AS len, q.weight_kg::float AS kg, (q.defective AND COALESCE(q.resolution,'') <> 'ACCEPT') AS bad,
              r.item_id, s.id AS svc_id, s.service_id AS svc_catalog, s.basis AS svc_basis,
              ac.sent_m
         FROM external_job_return_lines q
         LEFT JOIN alloc_capped ac ON ac.return_line_id=q.id
         JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
         JOIN external_job_services s ON s.job_id=q.job_id AND s.company_id=q.company_id AND COALESCE(s.added_at_billing, false) = false
        WHERE q.company_id=$1 AND ($2::uuid IS NULL OR q.job_id=$2)
          AND (EXISTS (SELECT 1 FROM external_job_return_line_services x WHERE x.return_line_id=q.id AND x.service_id=s.id)
               OR (NOT EXISTS (SELECT 1 FROM external_job_return_line_services x2 WHERE x2.return_line_id=q.id)
                   AND EXISTS (SELECT 1 FROM external_job_return_services bs WHERE bs.batch_id=q.batch_id AND bs.service_id=s.id))))
     SELECT j.qty_unit, e.job_id, j.supplier_id, j.legacy_billing_status, e.svc_id, e.svc_catalog, e.svc_basis,
            CASE WHEN e.svc_basis='FIXED' THEN NULL ELSE e.item_id END AS item_id, CASE WHEN e.svc_basis='FIXED' THEN NULL ELSE e.batch_id END AS batch_id,
            count(*)::int AS rolls, sum(e.len) AS recv_m, COALESCE(sum(e.kg),0) AS recv_kg, COALESCE(sum(e.len) FILTER (WHERE NOT e.bad),0) AS acc_m, COALESCE(sum(e.kg) FILTER (WHERE NOT e.bad),0) AS acc_kg,
            count(*) FILTER (WHERE NOT e.bad)::int AS acc_rolls, sum(e.sent_m) AS sent_m, count(*) FILTER (WHERE e.kg IS NULL)::int AS kg_missing
       FROM exec e JOIN external_jobs j ON j.id=e.job_id AND j.company_id=$1
      WHERE j.document_status='CONFIRMED' AND j.job_kind IN ('PROCESSING','LEGACY_RECEIPT','YARN_JOB') AND j.fee_posted_at IS NULL AND j.fee_amount IS NULL
        AND NOT EXISTS (SELECT 1 FROM manufacturing_external_links ml WHERE ml.company_id=j.company_id AND ml.job_id=j.id) AND NOT EXISTS (SELECT 1 FROM manufacturing_external_cost_shares ms WHERE ms.company_id=j.company_id AND ms.job_id=j.id)
        AND ($3::uuid IS NULL OR j.supplier_id=$3)
      GROUP BY j.qty_unit, e.job_id, j.supplier_id, j.legacy_billing_status, e.svc_id, e.svc_catalog, e.svc_basis, 8, 9`, [companyId, scope.jobId ?? null, scope.supplierId ?? null])).rows;
  const existing = new Map<string, { id: string; status: string; approved: string | null; currencyCode: string | null; suggestedCurrency: string | null }>();
  for (const r of (await db.query<{ id: string; status: string; job_service_id: string; fabric_item_id: string | null; batch_id: string | null; approved_service_id: string | null; currency_code: string | null; suggested_currency: string | null }>(
    `SELECT id, status, job_service_id, fabric_item_id, batch_id, approved_service_id, currency_code, suggested_currency FROM external_service_billing_lines WHERE company_id=$1 AND ($2::uuid IS NULL OR job_id=$2)`, [companyId, scope.jobId ?? null])).rows) {
    existing.set(`${r.job_service_id}|${r.fabric_item_id ?? ''}|${r.batch_id ?? ''}`, { id: r.id, status: r.status, approved: r.approved_service_id, currencyCode: r.currency_code, suggestedCurrency: r.suggested_currency });
  }
  const reworkKinds = new Map<string, string | null>();
  const FREE_NOTE: Record<string, string> = { FREE_REDO: 'إعادة تحضير مجانية بسبب خطأ المصبغة — بلا مصنعية جديدة', REPLACEMENT: 'تبديل بسبب عيب المصبغة — بلا مصنعية جديدة' };
  for (const x of rows) {
    const jid = String(x.job_id);
    if (!reworkKinds.has(jid)) reworkKinds.set(jid, ((await db.query('SELECT rework_kind FROM external_jobs WHERE id=$1', [jid])).rows[0]?.rework_kind as string | null) ?? null);
    const freeNote = FREE_NOTE[reworkKinds.get(jid) ?? ''] ?? null;
    const g: Grp = { kgJob: x.qty_unit === 'KG', jobId: String(x.job_id), supplierId: String(x.supplier_id), legacyStatus: (x.legacy_billing_status as string | null) ?? null, svcId: String(x.svc_id), svcCatalog: (x.svc_catalog as string | null) ?? null, svcBasis: x.svc_basis as PricingUnit,
      itemId: (x.item_id as string | null) ?? null, batchId: (x.batch_id as string | null) ?? null, rolls: Number(x.rolls), recvM: Number(x.recv_m), recvKg: Number(x.recv_kg), accM: Number(x.acc_m), accKg: Number(x.acc_kg), accRolls: Number(x.acc_rolls), sentM: x.sent_m == null ? null : Number(x.sent_m), kgMissing: Number(x.kg_missing) };
    const key = `${g.svcId}|${g.itemId ?? ''}|${g.batchId ?? ''}`;
    const have = existing.get(key);
    // الخدمة المعتمدة محاسبياً (إن صُحِّحت) هي مرجع السعر المقترح؛ الخدمة المسجّلة عند الاستلام تبقى كما هي.
    const priceCatalog = have?.approved ?? g.svcCatalog;
    const price = priceCatalog ? await resolveSupplierPrice(db, companyId, g.supplierId, priceCatalog, g.itemId) : null;
    // مهمة بوحدة الكيلو لا تحمل أمتاراً: التسعير بالمتر غير ممكن فيها (يُحوَّل للكيلو ولا يُقترح سعر متر)، والتسعير بالكيلو/التوب/المبلغ الثابت ممكن
    // سعر السن: مصنعية المتر = عدد السن (للإرسالية والخامة) × سعر السن؛ تُسعَّر الأمتار المستلمة. لا ينطبق على مهمة بالكيلو.
    let toothCount: number | null = null; let toothPrice: number | null = null;
    let effPrice = price;
    if (price?.pricingUnit === 'TOOTH') {
      toothPrice = price.unitPrice;
      if (g.itemId && !g.kgJob) {
        const tc = (await db.query('SELECT tooth_count::float AS n FROM external_job_tooth_counts WHERE job_id=$1 AND fabric_item_id=$2', [g.jobId, g.itemId])).rows[0];
        toothCount = tc ? Number(tc.n) : null;
      }
      effPrice = (toothCount && !g.kgJob) ? { ...price, unitPrice: Math.round(toothCount * price.unitPrice * 10000) / 10000, pricingUnit: 'METER' as PricingUnit } as never : null;
    }
    let unit: PricingUnit = (effPrice?.pricingUnit as PricingUnit | undefined) ?? (price?.pricingUnit === 'TOOTH' ? 'METER' : price?.pricingUnit as PricingUnit | undefined) ?? g.svcBasis;
    const unitCoerced = g.kgJob && unit === 'METER';
    if (unitCoerced) unit = 'KG';
    const basis: BillingBasis = price?.billingBasis ?? 'RECEIVED';
    const q = qtyOf(unit, g);
    const billable = basis === 'SENT' ? (q.sent ?? q.received) : basis === 'ACCEPTED' ? q.accepted : q.received;
    const defective = unit === 'METER' ? round3(g.recvM - g.accM) : unit === 'KG' ? round3(g.recvKg - g.accKg) : g.rolls - g.accRolls;
    const suggestedPrice = unitCoerced ? null : (effPrice?.unitPrice ?? null);
    const rawSuggestedCcy = unitCoerced ? null : (effPrice?.currencyCode ?? null);
    const resolvedCurrency = branchCurrency === 'EGP' ? 'EGP' : (rawSuggestedCcy ?? branchCurrency);
    if (!have) {
      await db.query(
        `INSERT INTO external_service_billing_lines (company_id,supplier_id,job_id,job_service_id,fabric_item_id,batch_id,pricing_unit,billing_basis,rolls,sent_qty,received_qty,accepted_qty,defective_qty,billable_qty,suggested_price,suggested_currency,currency_code,status,exclude_note,tooth_count,tooth_unit_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$18,$19,$20) ON CONFLICT DO NOTHING`,
        [companyId, g.supplierId, g.jobId, g.svcId, g.itemId, g.batchId, unit, basis, g.rolls, q.sent, q.received, q.accepted, defective, billable, suggestedPrice, resolvedCurrency,
          g.legacyStatus === 'FULL' || freeNote ? 'EXCLUDED' : 'PENDING', freeNote ?? (g.legacyStatus === 'FULL' ? 'مفوترة بالكامل بالبرنامج القديم (حسب بيانات الاستلام المرحّل)' : null), toothCount, toothPrice]);
    } else if (have.status === 'PENDING') {
      await db.query(
        `UPDATE external_service_billing_lines SET pricing_unit=$2,billing_basis=$3,rolls=$4,sent_qty=$5,received_qty=$6,accepted_qty=$7,defective_qty=$8,billable_qty=CASE WHEN override_reason IS NULL THEN $9 ELSE billable_qty END,suggested_price=$10,suggested_currency=$11,currency_code=$11,tooth_count=$12,tooth_unit_price=$13 WHERE id=$1`,
        [have.id, unit, basis, g.rolls, q.sent, q.received, q.accepted, defective, billable, suggestedPrice, resolvedCurrency, toothCount, toothPrice]);
    }
  }
}

/** شرط موحّد لاستبعاد المهام المسعّرة/المرحّلة سابقاً على مستوى المهمة أو المربوطة بالتصنيع الداخلي — مشترك بين الجدول وعدّاد التنبيهات (1=1). */
const BILLING_ELIGIBLE_JOB_WHERE = `j.fee_amount IS NULL AND j.fee_posted_at IS NULL AND NOT EXISTS (SELECT 1 FROM manufacturing_external_links ml WHERE ml.company_id=j.company_id AND ml.job_id=j.id) AND NOT EXISTS (SELECT 1 FROM manufacturing_external_cost_shares ms WHERE ms.company_id=j.company_id AND ms.job_id=j.id)`;

export interface BillingFilters { supplierId?: string | null; status?: string | null; jobId?: string | null; search?: string | null; from?: string | null; to?: string | null }
export async function listBillingLines(db: Db, companyId: string, f: BillingFilters = {}) {
  await syncBillingLines(db, companyId, { jobId: f.jobId ?? undefined, supplierId: f.supplierId ?? undefined });
  const params: unknown[] = [companyId]; const where = ['b.company_id=$1'];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.supplierId) add('b.supplier_id=?', f.supplierId);
  if (f.jobId) add('b.job_id=?', f.jobId);
  if (f.status) add('b.status=?', f.status);
  if (f.from) add('COALESCE(bt.received_at::date, j.sent_date) >= ?::date', f.from);
  if (f.to) add('COALESCE(bt.received_at::date, j.sent_date) <= ?::date', f.to);
  if (f.search?.trim()) {
    const rawSearch = f.search.trim();
    params.push(`%${rawSearch}%`); const n = params.length;
    const pureDigits = /^\d+$/.test(rawSearch) ? (rawSearch.replace(/^0+/, '') || '0') : null;
    const dsMatch = pureDigits === null ? rawSearch.match(/^DS[-_ ]*(\d+)$/i) : null;
    const dsDigits = dsMatch ? (dsMatch[1].replace(/^0+/, '') || '0') : null;
    let receiptCond: string;
    if (pureDigits !== null) {
      params.push(pureDigits); const m = params.length;
      receiptCond = `EXISTS (SELECT 1 FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id AND sl.slip_no ~ '[0-9]+$' AND COALESCE(NULLIF(ltrim(substring(sl.slip_no FROM '[0-9]+$'), '0'), ''), '0') = $${m})`;
    } else if (dsDigits !== null) {
      params.push(dsDigits); const m = params.length;
      receiptCond = `EXISTS (SELECT 1 FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id AND (sl.slip_no ILIKE $${n} OR (sl.slip_no ~* '^DS[-_ ]*[0-9]+$' AND COALESCE(NULLIF(ltrim(substring(sl.slip_no FROM '[0-9]+$'), '0'), ''), '0') = $${m})))`;
    } else {
      receiptCond = `EXISTS (SELECT 1 FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id AND sl.slip_no ILIKE $${n})`;
    }
    where.push(`(j.job_no ILIKE $${n} OR s.name ILIKE $${n} OR bt.dye_paper_no ILIKE $${n} OR j.legacy_dispatch_no ILIKE $${n} OR i.name ILIKE $${n} OR ${receiptCond})`);
  }
  return (await db.query(
    `SELECT b.id, b.status, b.supplier_id, s.name AS supplier_name, b.job_id, j.job_no, j.job_kind, j.legacy_dispatch_no, j.legacy_billing_status, j.legacy_billing_note, bt.id AS batch_id, bt.dye_paper_no AS supplier_paper_no, bt.received_at::text AS received_at,
            b.job_service_id, js.name AS service_name, js.service_id AS service_catalog_id, b.fabric_item_id, i.name AS item_name, i.internal_code AS item_code, b.tooth_count::float AS tooth_count, b.tooth_unit_price::float AS tooth_unit_price, b.pricing_unit, b.billing_basis, b.rolls,
            b.sent_qty::float AS sent_qty, b.received_qty::float AS received_qty, b.accepted_qty::float AS accepted_qty, b.defective_qty::float AS defective_qty, b.billable_qty::float AS billable_qty, b.override_reason,
            b.suggested_price::float AS suggested_price, b.suggested_currency, b.unit_price::float AS unit_price, b.currency_code, b.total::float AS total, b.exclude_note, b.invoice_id, inv.invoice_no AS invoice_no, inv.supplier_invoice_no,
            j.sent_date::text AS sent_date, ${RECEIPT_DATE_SQL} AS receipt_date, i.design_code AS item_design_code,
            (SELECT sl.slip_no FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id ORDER BY sl.created_at LIMIT 1) AS receipt_no,
            CASE WHEN js.added_at_billing THEN NULL ELSE js.name END AS received_service_name,
            CASE WHEN j.job_kind='LEGACY_RECEIPT' OR js.added_at_receipt OR js.added_at_billing THEN NULL ELSE js.name END AS sent_service_name,
            (j.job_kind='LEGACY_RECEIPT') AS sent_unknown_legacy,
            b.origin, b.scope_type, b.added_reason, b.added_at::text AS added_at, b.is_manual_service, b.duplicate_confirmed, b.roll_count_selected, b.sold_cost_policy, j.qty_unit,
            inv.parent_invoice_id, (SELECT pi.invoice_no FROM external_service_invoices pi WHERE pi.id=inv.parent_invoice_id) AS parent_invoice_no,
            (SELECT array_agg(br.roll_id) FROM external_service_billing_rolls br WHERE br.billing_line_id=b.id) AS selected_roll_ids,
            (SELECT string_agg(DISTINCT r.barcode, '، ' ORDER BY r.barcode) FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id WHERE br.billing_line_id=b.id) AS selected_barcodes,
            (SELECT string_agg(DISTINCT fc.name_ar, '، ') FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id LEFT JOIN fabric_colors fc ON fc.id=r.color_id WHERE br.billing_line_id=b.id) AS selected_colors,
            b.approved_service_id, ap.name AS approved_service_name, COALESCE(b.approved_service_id, js.service_id) AS billed_service_catalog_id, COALESCE(ap.name, js.name) AS billed_service_name,
            b.service_changed_at::text AS service_changed_at, b.service_change_reason,
            (SELECT json_build_object('price', x.unit_price::float, 'currency', x.currency_code, 'unit', x.pricing_unit, 'date', COALESCE(x.priced_at, x.created_at)::date::text, 'invoiceNo', iv.invoice_no, 'itemName', xi.name, 'sameItem', x.fabric_item_id IS NOT DISTINCT FROM b.fabric_item_id)
               FROM external_service_billing_lines x JOIN external_job_services xjs ON xjs.id=x.job_service_id LEFT JOIN external_service_invoices iv ON iv.id=x.invoice_id LEFT JOIN fabric_items xi ON xi.id=x.fabric_item_id
              WHERE x.company_id=b.company_id AND x.supplier_id=b.supplier_id AND x.id<>b.id AND x.status='INVOICED' AND x.pricing_unit=b.pricing_unit AND x.unit_price>0
                AND COALESCE(x.approved_service_id, xjs.service_id) = COALESCE(b.approved_service_id, js.service_id)
              ORDER BY (x.fabric_item_id IS NOT DISTINCT FROM b.fabric_item_id) DESC, COALESCE(x.priced_at, x.created_at) DESC LIMIT 1) AS last_price,
            (SELECT COALESCE(u.full_name,u.username) FROM users u WHERE u.id=b.service_changed_by) AS service_changed_by_name
       FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id AND j.company_id=b.company_id JOIN suppliers s ON s.id=b.supplier_id
       JOIN external_job_services js ON js.id=b.job_service_id LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id LEFT JOIN fabric_items i ON i.id=b.fabric_item_id LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id LEFT JOIN external_service_invoices inv ON inv.id=b.invoice_id
      WHERE ${where.join(' AND ')} AND ${BILLING_ELIGIBLE_JOB_WHERE} ORDER BY s.name, j.job_no, js.name, i.name LIMIT 2000`, params)).rows;
}

const priceLineInput = z.object({ lines: z.array(z.object({ id: uuid, unitPrice: z.coerce.number().min(0).max(1e9), currencyCode: z.string().trim().min(2).max(8).optional(), billableQty: z.coerce.number().min(0).max(999999999).optional(), overrideReason: z.string().trim().max(500).optional(), saveAsSupplierPrice: z.boolean().optional() }).strict()).min(1).max(500) }).strict();
/** تسعير بنود الخدمات (كل بند مستقل). تعديل الكمية المستحقة يتطلب سبباً ولا يمسّ الكمية المخزنية. تعديل سعر بند لا يغيّر سعر المورد الافتراضي إلا بحفظه صراحةً. */
export async function priceBillingLines(db: Db, companyId: string, userId: string, raw: unknown) {
  const input = priceLineInput.parse(raw);
  const branchCurrency = await resolveCompanyDefaultCurrency(db, companyId);
  let n = 0;
  for (const l of input.lines) {
    const b = (await db.query('SELECT * FROM external_service_billing_lines WHERE id=$1 AND company_id=$2 FOR UPDATE', [l.id, companyId])).rows[0];
    if (!b) fail('بند الفوترة غير موجود', 'NOT_FOUND');
    if (b.status === 'INVOICED') fail('البند مفوتر؛ لا يمكن تعديل سعره', 'INVALID_STATE');
    if (b.status === 'EXCLUDED') fail('البند مستبعد (مفوتر سابقاً بالبرنامج القديم)', 'INVALID_STATE');
    const cur = String(l.currencyCode || b.currency_code || b.suggested_currency || branchCurrency).toUpperCase();
    await assertBranchPricingCurrency(db, companyId, cur);
    if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [cur])).rows.length) fail('العملة غير موجودة');
    const computedQty = Number(b.billable_qty);
    let qty = computedQty; let reason: string | null = b.override_reason ?? null;
    if (l.billableQty != null && round3(l.billableQty) !== round3(computedQty)) {
      if (!l.overrideReason) fail('سبب اختلاف الكمية المستحقة عن المحسوبة مطلوب');
      qty = round3(l.billableQty); reason = l.overrideReason!;
    }
    const total = round2(qty * l.unitPrice);
    if (total > 9999999999.99) fail('إجمالي البند يتجاوز الحد المسموح');
    await db.query(`UPDATE external_service_billing_lines SET unit_price=$2, currency_code=$3, billable_qty=$4, override_reason=$5, total=$6, status='PRICED', priced_by=$7, priced_at=now() WHERE id=$1`, [l.id, l.unitPrice, cur, qty, reason, total, userId]);
    if (l.saveAsSupplierPrice) {
      const js = (await db.query('SELECT service_id FROM external_job_services WHERE id=$1', [b.job_service_id])).rows[0];
      const billedCatalog = (b.approved_service_id as string | null) ?? js?.service_id;
      if (billedCatalog) await addSupplierPrice(db, companyId, userId, b.supplier_id, { serviceId: billedCatalog, fabricItemId: b.fabric_item_id, unitPrice: l.unitPrice, currencyCode: cur, pricingUnit: b.pricing_unit, billingBasis: b.billing_basis });
    }
    n++;
  }
  return { priced: n };
}
const changeServiceInput = z.object({ lineId: uuid, serviceId: uuid, reason: z.string().trim().min(3, 'سبب تعديل الخدمة مطلوب').max(500) }).strict();
/**
 * تصحيح نوع الخدمة محاسبياً لبند فوترة (مثلاً «تحضير» ← «صباغة» بحسب فاتورة المصبغة).
 * لا يمسّ الكمية المخزنية ولا بيانات الإرسال/الاستلام ولا يعيد تنفيذ الاستلام؛ يسجّل الأصل والجديد والسبب والمستخدم.
 * السعر السابق لا يُعتمد تلقائياً: يُصفَّر ويعود البند «بانتظار التسعير» بسعر مقترح من دليل أسعار المورد للخدمة الجديدة.
 */
export async function changeBillingService(db: PoolClient, companyId: string, userId: string, raw: unknown) {
  const input = changeServiceInput.parse(raw);
  const b = (await db.query(
    `SELECT b.*, js.service_id AS received_catalog_id, js.name AS received_name FROM external_service_billing_lines b JOIN external_job_services js ON js.id=b.job_service_id
      WHERE b.id=$1 AND b.company_id=$2 FOR UPDATE OF b`, [input.lineId, companyId])).rows[0];
  if (!b) fail('بند الفوترة غير موجود', 'NOT_FOUND');
  if (b.status === 'INVOICED') fail('البند مفوتر؛ لا تُعدَّل خدمته مباشرة — يلزم إلغاء الفاتورة أولاً (التصحيح المحاسبي الحالي)', 'INVALID_STATE');
  if (b.status === 'EXCLUDED') fail('البند مستبعد؛ أعده للانتظار أولاً', 'INVALID_STATE');
  const target = (await db.query<{ id: string; name: string; is_active: boolean; domain: string }>('SELECT id, name, is_active, domain FROM external_job_preparation_types WHERE id=$1 AND company_id=$2', [input.serviceId, companyId])).rows[0];
  if (!target) fail('الخدمة غير موجودة في دليل خدمات المصنعية', 'NOT_FOUND');
  if (!target.is_active) fail('الخدمة موقوفة في الدليل');
  const fromId: string | null = b.approved_service_id ?? b.received_catalog_id ?? null;
  const fromName: string = b.approved_service_id
    ? ((await db.query('SELECT name FROM external_job_preparation_types WHERE id=$1', [b.approved_service_id])).rows[0]?.name as string)
    : (b.received_name as string);
  if (fromId && fromId === target.id) fail('هذه هي الخدمة المعتمدة حالياً للبند');
  // العودة للخدمة المسجّلة عند الاستلام = إزالة التصحيح (NULL)
  const store = target.id === b.received_catalog_id ? null : target.id;
  const branchCurrency = await resolveCompanyDefaultCurrency(db, companyId);
  const nextSuggested = await resolveSupplierPrice(db, companyId, b.supplier_id, target.id, b.fabric_item_id);
  const nextCcy = branchCurrency === 'EGP' ? 'EGP' : (nextSuggested?.currencyCode ?? branchCurrency);
  await db.query(
    `UPDATE external_service_billing_lines SET approved_service_id=$2, service_changed_by=$3, service_changed_at=now(), service_change_reason=$4,
            status='PENDING', unit_price=NULL, suggested_price=$5, suggested_currency=$6, currency_code=$6, total=NULL, override_reason=NULL, priced_by=NULL, priced_at=NULL WHERE id=$1`,
    [b.id, store, userId, input.reason, nextSuggested?.unitPrice ?? null, nextCcy]);
  await db.query(
    `INSERT INTO external_service_billing_service_changes (company_id, billing_line_id, from_service_id, from_service_name, to_service_id, to_service_name, reason, changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [companyId, b.id, fromId, fromName, target.id, target.name, input.reason, userId]);
  // تحديث الكمية/الوحدة/السعر المقترح وفق الخدمة الجديدة ودليل أسعار المورد (البند الآن PENDING فيُعاد احتسابه)
  await syncBillingLines(db, companyId, { jobId: b.job_id });
  return { id: b.id as string, serviceName: target.name };
}
export async function listBillingServiceChanges(db: Db, companyId: string, lineId: string) {
  return (await db.query(
    `SELECT c.id, c.from_service_name, c.to_service_name, c.reason, c.changed_at::text AS changed_at, COALESCE(u.full_name,u.username) AS by
       FROM external_service_billing_service_changes c LEFT JOIN users u ON u.id=c.changed_by WHERE c.company_id=$1 AND c.billing_line_id=$2 ORDER BY c.changed_at DESC`, [companyId, lineId])).rows;
}

/** تفاصيل فاتورة خدمات: كل بنودها وخدماتها ومراجع الاستلام المرتبطة (سطر واحد بالسجل، التفاصيل عند الفتح). */
export async function getServiceInvoiceDetail(db: Db, companyId: string, invoiceId: string) {
  const inv = (await db.query(
    `SELECT i.id, i.invoice_no, i.source, i.unlinked_reason, i.supplier_id, s.name AS supplier_name, i.supplier_invoice_no, i.supplier_invoice_date::text AS supplier_invoice_date, i.currency_code, i.total::float AS total, COALESCE(i.subtotal, i.total)::float AS subtotal, i.discount_type, i.discount_value::float AS discount_value, i.discount_amount::float AS discount_amount, i.tax_type, i.tax_value::float AS tax_value, i.tax_amount::float AS tax_amount, i.status, i.revision_no, i.parent_invoice_id, (SELECT pi.invoice_no FROM external_service_invoices pi WHERE pi.id=i.parent_invoice_id) AS parent_invoice_no, i.supplemental_for_job_id, i.supplemental_for_batch_id, i.attachments, i.notes, i.created_at::text AS created_at
       FROM external_service_invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.id=$1 AND i.company_id=$2`, [invoiceId, companyId])).rows[0];
  if (!inv) fail('الفاتورة غير موجودة', 'NOT_FOUND');
  const lines = (await db.query(
    `SELECT b.id, b.job_id, j.job_no, j.job_kind, bt.id AS batch_id, bt.dye_paper_no AS supplier_paper_no, bt.received_at::text AS received_at,
            (SELECT sl.slip_no FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id ORDER BY sl.created_at LIMIT 1) AS receipt_no,
            js.name AS received_service_name, COALESCE(ap.name, js.name) AS billed_service_name, (b.approved_service_id IS NOT NULL) AS service_changed, b.service_change_reason,
            i.name AS item_name, i.design_code AS item_design_code, b.pricing_unit, b.billable_qty::float AS billable_qty, b.unit_price::float AS unit_price, b.currency_code, b.total::float AS total,
            b.origin, b.scope_type, b.added_reason, b.roll_count_selected, b.is_manual_service, b.duplicate_confirmed,
            (SELECT string_agg(DISTINCT r.barcode, '، ' ORDER BY r.barcode) FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id WHERE br.billing_line_id=b.id) AS selected_barcodes,
            (SELECT string_agg(DISTINCT fc.name_ar, '، ') FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id LEFT JOIN fabric_colors fc ON fc.id=r.color_id WHERE br.billing_line_id=b.id) AS selected_colors
       FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id LEFT JOIN fabric_items i ON i.id=b.fabric_item_id LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id
      WHERE b.company_id=$1 AND b.invoice_id=$2 ORDER BY j.job_no, bt.received_at, js.name, i.name`, [companyId, invoiceId])).rows;
  const direct = inv.source === 'DIRECT'
    ? (await db.query(`SELECT d.id, p.name AS service_name, d.description, d.quantity::float AS quantity, d.pricing_unit, d.unit_price::float AS unit_price, d.total::float AS total FROM external_service_direct_lines d JOIN external_job_preparation_types p ON p.id=d.service_id WHERE d.company_id=$1 AND d.invoice_id=$2`, [companyId, invoiceId])).rows
    : [];
  return { invoice: inv, lines, direct };
}

/** مستندات الاستلام التي تحتاج معالجة محاسبية (لإشعارات المصنعية وكبسولات الرئيسية): مجمّعة بنفس docKey ونفس نطاق listBillingLines (1=1). */
export async function listExternalBillingAlertDocs(db: Db, companyId: string, limit: number | null = 2000) {
  await syncBillingLines(db, companyId);
  return (await db.query(
    `SELECT b.job_id, bt.id AS batch_id, COALESCE(bt.id::text, 'job:' || b.job_id::text) AS doc_key,
            j.job_no, j.job_kind, s.name AS supplier,
            COALESCE((SELECT sl.slip_no FROM intake_dispatch_slips sl WHERE sl.return_batch_id=b.batch_id AND sl.company_id=b.company_id ORDER BY sl.created_at LIMIT 1), j.job_no) AS doc_no,
            count(*) FILTER (WHERE b.status='PENDING')::int AS pending, count(*) FILTER (WHERE b.status='PRICED')::int AS priced,
            EXISTS (SELECT 1 FROM external_jobs jj WHERE jj.id=b.job_id AND jj.job_kind='PROCESSING' AND jj.lifecycle_closed_at IS NULL
                    AND EXISTS (SELECT 1 FROM external_job_lines l WHERE l.job_id=jj.id AND l.company_id=jj.company_id AND l.line_status='SENT')) AS partial
       FROM external_service_billing_lines b
       JOIN external_jobs j ON j.id=b.job_id AND j.company_id=b.company_id
       JOIN suppliers s ON s.id=b.supplier_id
       JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id
      WHERE b.company_id=$1 AND b.status IN ('PENDING','PRICED') AND ${BILLING_ELIGIBLE_JOB_WHERE}
      GROUP BY b.job_id, bt.id, b.batch_id, j.job_no, j.job_kind, s.name, b.company_id
      ORDER BY max(b.created_at) DESC LIMIT $2::int`, [companyId, limit])).rows as Array<{ job_id: string; batch_id: string | null; doc_key: string; job_no: string; job_kind: string; supplier: string; doc_no: string; pending: number; priced: number; partial: boolean }>;
}

/** استبعاد بنود (مفوترة سابقاً بالبرنامج القديم) أو إعادتها للانتظار. لا يغيّر أي كمية مخزنية. */
/**
 * إلغاء خدمة (استبعادها من التسعير والفوترة) أو استعادتها قبل الاعتماد/الفوترة. سبب الإلغاء إلزامي.
 * لا أثر على الأتواب المستلمة ولا الكميات المخزنية (يمسّ بند الفوترة فقط). يُسجَّل كل بند في سجل العمليات.
 */
export async function setBillingExcluded(db: Db, companyId: string, ids: string[], exclude: boolean, note: string, userId: string | null = null) {
  if (exclude && note.trim().length < 3) fail('سبب إلغاء الخدمة مطلوب (3 أحرف على الأقل)');
  const prev = (await db.query(
    `SELECT b.id, b.status, b.exclude_note, b.job_id, j.job_no, js.name AS service_name, i.name AS item_name, b.received_qty::float AS received_qty
       FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id AND j.company_id=b.company_id
       JOIN external_job_services js ON js.id=b.job_service_id LEFT JOIN fabric_items i ON i.id=b.fabric_item_id
      WHERE b.company_id=$1 AND b.id = ANY($2::uuid[]) AND b.status IN (${exclude ? `'PENDING','PRICED'` : `'EXCLUDED'`}) FOR UPDATE OF b`, [companyId, ids])).rows;
  if (!prev.length) return { updated: 0 };
  const r = await db.query(
    `UPDATE external_service_billing_lines SET status=$3, exclude_note=$4
      WHERE company_id=$1 AND id = ANY($2::uuid[]) AND status IN (${exclude ? `'PENDING','PRICED'` : `'EXCLUDED'`}) RETURNING id`,
    [companyId, prev.map((p) => p.id), exclude ? 'EXCLUDED' : 'PENDING', exclude ? note.trim() : null]);
  for (const p of prev) {
    await insertAuditLog(db as PoolClient, {
      companyId, userId, action: exclude ? 'EXTERNAL_BILLING_SERVICE_CANCELLED' : 'EXTERNAL_BILLING_SERVICE_RESTORED', entityType: 'external_service_billing_line', entityId: p.id,
      details: { jobNo: p.job_no, service: p.service_name, item: p.item_name, receivedQty: p.received_qty, previousStatus: p.status, ...(exclude ? { reason: note.trim() } : { previousCancelReason: p.exclude_note }) },
    });
  }
  return { updated: r.rows.length };
}

/** أتواب مستند استلام (دفعة) أو مصنعية كاملة للعرض التفصيلي والتصدير: للقراءة فقط. */
export async function listBillingRolls(db: Db, companyId: string, f: { jobId: string; batchId?: string | null }) {
  const params: unknown[] = [companyId, f.jobId]; let batch = '';
  if (f.batchId) { params.push(f.batchId); batch = ` AND rl.batch_id=$${params.length}`; }
  return (await db.query(
    `SELECT rl.id, rl.batch_id, fr.item_id, fr.barcode, rl.original_barcode, rl.length_m::float AS length_m, rl.weight_kg::float AS weight_kg, rl.defective,
            fc.name_ar AS color_name, fc.color_code
       FROM external_job_return_lines rl JOIN fabric_rolls fr ON fr.id=rl.result_roll_id AND fr.company_id=rl.company_id
       LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      WHERE rl.company_id=$1 AND rl.job_id=$2${batch} ORDER BY fr.item_id, fc.name_ar, fr.barcode LIMIT 5000`, params)).rows;
}

const adjustS = z.object({ type: z.enum(['FIXED', 'PERCENT']), value: z.coerce.number().min(0).max(1e9) });
type Adjust = z.infer<typeof adjustS>;
/** إجمالي الخدمات - الخصم (ثابت/نسبة) = بعد الخصم، + الضريبة (ثابتة/نسبة من بعد الخصم) = الصافي المستحق للمورد. */
export function computeInvoiceAdjust(subtotal: number, discount?: Adjust | null, tax?: Adjust | null) {
  const sub = round2(subtotal);
  const d = discount && discount.value > 0 ? round2(discount.type === 'PERCENT' ? (sub * discount.value) / 100 : discount.value) : 0;
  if (discount?.type === 'PERCENT' && discount.value > 100) fail('نسبة الخصم لا تتجاوز 100%');
  if (d > sub) fail('الخصم أكبر من إجمالي الخدمات');
  const after = round2(sub - d);
  const t = tax && tax.value > 0 ? round2(tax.type === 'PERCENT' ? (after * tax.value) / 100 : tax.value) : 0;
  const net = round2(after + t);
  if (!(net > 0)) fail('صافي المستحق يجب أن يكون أكبر من صفر');
  return { subtotal: sub, discountAmount: d, afterDiscount: after, taxAmount: t, net };
}
export type SoldCostPolicy = 'EXPENSE' | 'COGS';
const invoiceInput = z.object({
  discount: adjustS.optional(), tax: adjustS.optional(),
  supplierId: uuid, supplierInvoiceNo: z.string().trim().min(1).max(100), supplierInvoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), lineIds: z.array(uuid).min(1).max(1000),
  attachments: z.array(attachmentS).max(10).default([]), notes: z.string().trim().max(1000).optional(), acknowledgeUnknownBilling: z.boolean().optional(), acknowledgeOpeningBalance: z.boolean().optional(),
  soldPolicy: z.enum(['EXPENSE', 'COGS']).optional(),
  parentInvoiceId: uuid.optional().nullable(),
  supplementalForJobId: uuid.optional().nullable(),
  supplementalForBatchId: uuid.optional().nullable(),
}).strict();
// ───────────── تحميل تكلفة الخدمات المفوترة على الأتواب المستفيدة (التكلفة الرسمية) ─────────────
const CAP_STATUSES = ['AVAILABLE', 'RESERVED', 'DAMAGED'];
export interface LoadPlan {
  lineId: string; rollId: string; barcode?: string; itemName?: string | null; colorName?: string | null;
  share: number; capInv: number; cogsInv: number; expInv: number; soldPolicy: SoldCostPolicy;
  reason: string | null; rollCcy: string | null; rate: number | null;
  originalQty: number; remaining: number | null; soldPct: number;
  before: number | null; after: number | null; delta: number;
}
export type BillingRow = { id: string; job_id: string; job_service_id: string; fabric_item_id: string | null; batch_id: string | null; pricing_unit: PricingUnit; total: string; currency_code: string; origin?: string | null; sold_cost_policy?: SoldCostPolicy | null };

async function unitsPerUsd(db: PoolClient, companyId: string, ccy: string): Promise<number | null> {
  if (ccy === 'USD') return 1;
  const r = await getExchangeRateToUsdTx(db, companyId, ccy);
  return r && r > 0 ? Number(r) : null;
}
/**
 * يوزّع قيمة كل بند فوترة على الأتواب التي نُفّذت عليها الخدمة فعلاً (للخدمات المضافة بعد الاستلام من external_service_billing_rolls،
 * ولخدمات الاستلام الأصلية من external_job_return_line_services)، بنسبة كمية التسعير (متر/كيلو/توب/مقدار المهمة للمبلغ الثابت).
 * الجزء الخاص بالمتبقي من الأتواب في المخزون يُحمَّل على تكلفتها الرسمية (بتحويل معتمد عند اختلاف العملة)؛
 * وما بيع منه أو استُهلك جزئياً يُعالج حسب السياسة المعتمدة (EXPENSE: مصروف أجرة، أو COGS: تكلفة المبيعات).
 */
export async function planCostLoads(
  db: PoolClient, companyId: string, invoiceCcy: string, lines: BillingRow[],
  opts: { soldPolicy?: SoldCostPolicy; forUpdate?: boolean } = {},
): Promise<LoadPlan[]> {
  const out: LoadPlan[] = [];
  const rateCache = new Map<string, number | null>();
  const rate = async (c: string) => { if (!rateCache.has(c)) rateCache.set(c, await unitsPerUsd(db, companyId, c)); return rateCache.get(c)!; };
  const lockSql = opts.forUpdate === false ? '' : ' FOR UPDATE OF r';
  for (const l of lines) {
    const jobRow = (await db.query<{ qty_unit: string }>('SELECT qty_unit FROM external_jobs WHERE id=$1 AND company_id=$2', [l.job_id, companyId])).rows[0];
    const isKgJob = jobRow?.qty_unit === 'KG';
    const soldPolicy: SoldCostPolicy = opts.soldPolicy ?? (l.sold_cost_policy === 'COGS' ? 'COGS' : 'EXPENSE');
    let ben: Array<{ roll_id: string; barcode: string; item_name: string | null; color_name: string | null; len: number; kg: number | null; status: string; cur_len: number; unit_cost: number | null; ccy: string | null }>;
    if (l.origin === 'BILLING_ADDED') {
      ben = (await db.query(
        `SELECT br.roll_id, r.barcode, fi.name AS item_name, fc.name_ar AS color_name,
                COALESCE(q.length_m, r.length_m)::float AS len, q.weight_kg::float AS kg,
                r.status, r.length_m::float AS cur_len, r.unit_cost::float AS unit_cost, r.currency_code AS ccy
           FROM external_service_billing_rolls br
           JOIN fabric_rolls r ON r.id=br.roll_id AND r.company_id=br.company_id
           LEFT JOIN external_job_return_lines q ON q.id=br.return_line_id AND q.company_id=br.company_id
           LEFT JOIN fabric_items fi ON fi.id=r.item_id
           LEFT JOIN fabric_colors fc ON fc.id=r.color_id
          WHERE br.company_id=$1 AND br.billing_line_id=$2
          ORDER BY r.barcode, br.id${lockSql}`, [companyId, l.id])).rows;
    } else {
      const svc = (await db.query<{ id: string }>('SELECT id FROM external_job_services WHERE id=$1', [l.job_service_id])).rows[0];
      ben = (await db.query(
        `SELECT q.result_roll_id AS roll_id, r.barcode, fi.name AS item_name, fc.name_ar AS color_name,
                q.length_m::float AS len, q.weight_kg::float AS kg,
                r.status, r.length_m::float AS cur_len, r.unit_cost::float AS unit_cost, r.currency_code AS ccy
           FROM external_job_return_lines q
           JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
           LEFT JOIN fabric_items fi ON fi.id=r.item_id
           LEFT JOIN fabric_colors fc ON fc.id=r.color_id
          WHERE q.company_id=$1 AND q.job_id=$2 AND ($3::uuid IS NULL OR q.batch_id=$3) AND ($4::uuid IS NULL OR r.item_id=$4)
            AND (EXISTS (SELECT 1 FROM external_job_return_line_services x WHERE x.return_line_id=q.id AND x.service_id=$5)
                 OR (NOT EXISTS (SELECT 1 FROM external_job_return_line_services x2 WHERE x2.return_line_id=q.id)
                     AND EXISTS (SELECT 1 FROM external_job_return_services bs WHERE bs.batch_id=q.batch_id AND bs.service_id=$5)))
          ORDER BY q.id${lockSql}`, [companyId, l.job_id, l.batch_id, l.fabric_item_id, svc?.id ?? l.job_service_id])).rows;
    }
    if (!ben.length) continue;
    const useKg = l.pricing_unit === 'KG' && !isKgJob && ben.every((b) => b.kg != null && b.kg > 0);
    const w = ben.map((b) => (l.pricing_unit === 'ROLL' ? 1 : useKg ? b.kg! : (b.len > 0 ? b.len : 1)));
    const W = w.reduce((n, x) => n + x, 0) || 1;
    const total = Number(l.total);
    let left = round2(total);
    ben.forEach((b, i) => {
      const share = i === ben.length - 1 ? left : round2((total * w[i]) / W);
      left = round2(left - share);
      (b as unknown as { share: number }).share = share;
    });
    for (const b of ben as Array<(typeof ben)[number] & { share: number }>) {
      let frac = CAP_STATUSES.includes(b.status) && b.len > 0 ? Math.min(1, b.cur_len / b.len) : 0;
      const origFrac = frac;
      let reason: string | null = frac === 0 ? (b.status === 'INACTIVE' ? 'WRITTEN_OFF' : 'SOLD') : frac < 1 ? 'PARTIAL_SOLD' : null;
      let rr: number | null = null;
      if (frac > 0 && (b.unit_cost == null || !b.ccy)) { frac = 0; reason = 'NO_BASE_COST'; }
      if (frac > 0 && b.ccy !== invoiceCcy) {
        const ri = await rate(invoiceCcy), rb = await rate(String(b.ccy));
        if (!ri || !rb) { frac = 0; reason = 'NO_RATE'; } else rr = rb / ri;
      }
      const capInv = round2(b.share * frac);
      const nonCap = round2(b.share - capInv);
      const isSoldReason = reason === 'SOLD' || reason === 'PARTIAL_SOLD';
      const cogsInv = isSoldReason && soldPolicy === 'COGS' ? nonCap : 0;
      const expInv = round2(nonCap - cogsInv);
      const capRoll = capInv * (rr ?? 1);
      const delta = frac > 0 && b.cur_len > 0 ? capRoll / b.cur_len : 0;
      out.push({
        lineId: l.id, rollId: b.roll_id, barcode: b.barcode, itemName: b.item_name, colorName: b.color_name,
        share: b.share, capInv, cogsInv, expInv, soldPolicy, reason, rollCcy: b.ccy, rate: rr,
        originalQty: b.len, remaining: b.cur_len, soldPct: Math.round((1 - origFrac) * 10000) / 100,
        before: b.unit_cost, after: frac > 0 && b.unit_cost != null ? Math.round((b.unit_cost + delta) * 10000) / 10000 : b.unit_cost, delta,
      });
    }
  }
  return out;
}
export async function applyCostLoads(
  db: PoolClient, companyId: string, invoiceId: string, ccy: string, plans: LoadPlan[],
  opts: { createdInRevisionId?: string | null } = {},
) {
  for (const p of plans) {
    // أكثر من خدمة على التوب نفسه بفاتورة واحدة: تتراكم فوق التكلفة الحالية (لا تُستبدل)
    let before = p.before, after = p.after;
    if (p.capInv > 0 && p.delta > 0) {
      const cur = (await db.query<{ c: string | null }>('SELECT unit_cost::text AS c FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE', [p.rollId, companyId])).rows[0];
      before = cur?.c == null ? null : Number(cur.c);
      after = before == null ? null : Math.round((before + p.delta) * 10000) / 10000;
      if (after != null) await db.query('UPDATE fabric_rolls SET unit_cost=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [p.rollId, companyId, after]);
    }
    await db.query(
      `INSERT INTO external_service_cost_loads (company_id,invoice_id,billing_line_id,roll_id,share_amount,invoice_currency,capitalized_amount,cogs_amount,expensed_amount,sold_policy,expense_reason,roll_currency,rate_used,remaining_len_m,unit_cost_before,unit_cost_after,delta_per_m,created_in_revision_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [companyId, invoiceId, p.lineId, p.rollId, p.share, ccy, p.capInv, p.cogsInv, p.expInv, p.soldPolicy, p.reason, p.rollCcy, p.rate, p.remaining, before, after, p.delta, opts.createdInRevisionId ?? null]);
  }
}

/** الأرصدة الافتتاحية للمورد (قيود OPENING على ذمته) لمراجعتها قبل مديونية جديدة من استلام مرحّل. */
export async function supplierOpeningBalance(db: Db, companyId: string, supplierId: string) {
  return (await db.query(
    `SELECT jl.currency_code AS currency, round(sum(jl.credit - jl.debit),2)::float AS balance, max(je.entry_date)::text AS as_of FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
      WHERE je.company_id=$1 AND je.source_type='OPENING' AND je.status='POSTED' AND jl.party_type='SUPPLIER' AND jl.party_id=$2 GROUP BY 1 HAVING sum(jl.credit - jl.debit) <> 0 ORDER BY 1`, [companyId, supplierId])).rows;
}

/**
 * إنشاء فاتورة/فواتير خدمات للمورد: بنود مسعّرة من دفعة أو عدة دفعات أو عدة إرساليات، وجزء من الخدمات (الباقي مؤجل). فاتورة لكل عملة.
 * القيد: مدين مخزون (المحمَّل على أتواب موجودة) + مدين مصروف أجرة (الباقي) / دائن ذمة المورد — بعملة الفاتورة دون جمع عملات مختلفة.
 * ويُحمَّل الجزء المخزني على التكلفة الرسمية للأتواب المستفيدة (مرة واحدة لكل بند×توب). لا يُفوتر بندٌ مرتين.
 */
export async function createServiceInvoices(db: PoolClient, companyId: string, userId: string, raw: unknown) {
  const input = invoiceInput.parse(raw);
  await assertSupplier(db, companyId, input.supplierId);
  const lines = (await db.query(
    `SELECT b.*, j.legacy_billing_status, j.job_no, j.job_kind FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id WHERE b.company_id=$1 AND b.id = ANY($2::uuid[]) ORDER BY b.id FOR UPDATE OF b`, [companyId, input.lineIds])).rows;
  if (lines.length !== new Set(input.lineIds).size) fail('بند غير موجود');
  for (const l of lines) {
    if (l.supplier_id !== input.supplierId) fail('كل البنود يجب أن تتبع المورد نفسه');
    if (l.status === 'INVOICED') fail('بند مفوتر مسبقاً؛ لا تُكرَّر المديونية', 'DUPLICATE');
    if (l.status !== 'PRICED') fail('سعّر البنود أولاً قبل الفوترة', 'INVALID_STATE');
  }
  // مراجعات الاعتماد: تُقبل إن وُجدت محفوظة بقاعدة البيانات لنفس المستند وما زالت صالحة، أو تُمرَّر الآن فتُحفظ. وإن لزم أكثر من تأكيد تُعاد معاً في رسالة واحدة.
  const needs: string[] = [];
  const toRecord: Array<{ jobId: string; kind: 'UNKNOWN_BILLING' | 'OPENING_BALANCE'; fp: string }> = [];
  const validAck = async (jobId: string, kind: string, fp: string) => (await db.query(
    `SELECT 1 FROM external_billing_acks WHERE company_id=$1 AND job_id=$2 AND kind=$3 AND fingerprint=$4 LIMIT 1`, [companyId, jobId, kind, fp])).rows.length > 0;
  // لا تأكيدات روتينية لمجرد أن الاستلام مرحَّل من البرنامج القديم أو أن للمورد رصيداً افتتاحياً.
  // يُطلب التأكيد فقط عند تعارض/عدم يقين فعلي: (أ) الاستلام مفوتر سابقاً كلياً/جزئياً، أو (ب) حالته غير معروفة ولدى المورد رصيد افتتاحي بتاريخ لا يسبق تاريخ الاستلام
  // (فقد يكون الرصيد شاملاً له). الاستلام الأحدث من تاريخ الرصيد الافتتاحي لا يتضمنه الرصيد. حماية التكرار (بند مفوتر/رقم فاتورة المورد) تبقى كما هي.
  const legacyJobs = new Map<string, { jobNo: string; status: string | null; sentDate: string | null }>();
  for (const l of lines) if (l.job_kind === 'LEGACY_RECEIPT' || l.legacy_billing_status === 'FULL' || l.legacy_billing_status === 'PARTIAL') {
    legacyJobs.set(l.job_id, { jobNo: l.job_no, status: l.legacy_billing_status ?? null, sentDate: null });
  }
  if (legacyJobs.size) {
    const dates = await db.query<{ id: string; sent_date: string | null }>('SELECT id, sent_date::text AS sent_date FROM external_jobs WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, [...legacyJobs.keys()]]);
    for (const d of dates.rows) legacyJobs.get(d.id)!.sentDate = d.sent_date;
    const ob = await supplierOpeningBalance(db, companyId, input.supplierId);
    const fp = ob.map((x) => `${x.currency}:${x.balance}`).join('|');
    for (const [jobId, j] of legacyJobs) {
      if (j.status === 'FULL' || j.status === 'PARTIAL') {
        const k = j.status;
        if (await validAck(jobId, 'UNKNOWN_BILLING', k)) continue;
        if (input.acknowledgeUnknownBilling) toRecord.push({ jobId, kind: 'UNKNOWN_BILLING', fp: k });
        else needs.push(`الاستلام المرحّل ${j.jobNo} مفوتر سابقاً (${k === 'FULL' ? 'كلياً' : 'جزئياً'}) في البرنامج القديم؛ أكّد أن هذا الجزء غير مُحتسَب على المورد أو استبعد البند`);
        continue;
      }
      if (j.status !== 'UNKNOWN' && j.status != null) continue;
      const conflict = ob.filter((x) => !j.sentDate || !x.as_of || x.as_of >= j.sentDate);
      if (!conflict.length) continue; // الرصيد الافتتاحي أسبق من الاستلام: لا يتضمنه
      const okUnknown = await validAck(jobId, 'UNKNOWN_BILLING', 'UNKNOWN');
      const okOpening = await validAck(jobId, 'OPENING_BALANCE', fp);
      if (okUnknown && okOpening) continue;
      if (input.acknowledgeUnknownBilling || input.acknowledgeOpeningBalance) {
        if (!okUnknown) toRecord.push({ jobId, kind: 'UNKNOWN_BILLING', fp: 'UNKNOWN' });
        if (!okOpening) toRecord.push({ jobId, kind: 'OPENING_BALANCE', fp });
      } else if (!needs.some((n) => n.includes('رصيد افتتاحي'))) {
        needs.push(`حالة الفوترة السابقة للاستلام ${j.jobNo} غير معروفة، وللمورد رصيد افتتاحي (${conflict.map((x) => `${x.balance} ${x.currency}`).join('، ')}) بتاريخ ${conflict[0]!.as_of ?? '—'} لا يسبق تاريخ الاستلام — راجع أنه لا يتضمن مستحقات هذا الاستلام`);
      }
    }
  }
  if (needs.length) fail(needs.join(' | '), 'INVALID_STATE');
  for (const r of toRecord) await db.query(
    `INSERT INTO external_billing_acks (company_id,job_id,kind,fingerprint,reason,acknowledged_by) VALUES ($1,$2,$3,$4,$5,$6)`, [companyId, r.jobId, r.kind, r.fp, input.notes || 'مراجعة عند الاعتماد', userId]);
  const byCur = new Map<string, typeof lines>();
  for (const l of lines) (byCur.get(l.currency_code) ?? byCur.set(l.currency_code, []).get(l.currency_code)!).push(l);
  if (input.parentInvoiceId) {
    const pInv = (await db.query('SELECT supplier_id FROM external_service_invoices WHERE id=$1 AND company_id=$2', [input.parentInvoiceId, companyId])).rows[0];
    if (!pInv) fail('الفاتورة الأصلية المرتبطة غير موجودة', 'NOT_FOUND');
    if (pInv.supplier_id !== input.supplierId) fail('الفاتورة الأصلية المرتبطة تتبع مورداً آخر');
  }
  const out: Array<{ id: string; invoiceNo: string; currency: string; total: number; lines: number; capitalized: number; cogs: number; expensed: number; parentInvoiceId: string | null; rolls: LoadPlan[] }> = [];
  if (byCur.size > 1 && (input.discount?.type === 'FIXED' || input.tax?.type === 'FIXED')) fail('الخصم/الضريبة الثابتان لا يصحّان مع أكثر من عملة؛ استعمل النسبة أو أنشئ فاتورة لكل عملة');
  for (const [cur, ls] of byCur) {
    const subtotal = round2(ls.reduce((n, l) => n + Number(l.total), 0));
    const adj = computeInvoiceAdjust(subtotal, input.discount, input.tax);
    const total = adj.net;
    const factor = subtotal > 0 ? total / subtotal : 1;
    await assertSupplierInvoiceNoFree(db, companyId, input.supplierId, input.supplierInvoiceNo, cur);
    const invoiceNo = await generateSequentialDocumentNo(db, companyId, 'EXTERNAL_SERVICE_INVOICE');
    let inv: { id: string };
    try {
      inv = (await db.query(
        `INSERT INTO external_service_invoices (company_id,invoice_no,supplier_id,supplier_invoice_no,supplier_invoice_date,currency_code,total,attachments,notes,created_by,subtotal,discount_type,discount_value,discount_amount,tax_type,tax_value,tax_amount,parent_invoice_id,supplemental_for_job_id,supplemental_for_batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [companyId, invoiceNo, input.supplierId, input.supplierInvoiceNo, input.supplierInvoiceDate, cur, total, JSON.stringify(input.attachments), input.notes || null, userId, adj.subtotal, adj.discountAmount > 0 ? input.discount!.type : null, adj.discountAmount > 0 ? input.discount!.value : null, adj.discountAmount, adj.taxAmount > 0 ? input.tax!.type : null, adj.taxAmount > 0 ? input.tax!.value : null, adj.taxAmount, input.parentInvoiceId ?? null, input.supplementalForJobId ?? null, input.supplementalForBatchId ?? null])).rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === '23505') fail('فاتورة المورد بهذا الرقم والعملة مسجّلة مسبقاً؛ لا تُكرَّر المديونية', 'DUPLICATE');
      throw e;
    }
    const plans = await planCostLoads(db, companyId, cur, (ls as unknown as BillingRow[]).map((l) => (factor === 1 ? l : { ...l, total: round2(Number(l.total) * factor) as never })), { soldPolicy: input.soldPolicy });
    const capitalized = round2(plans.reduce((n, p) => n + p.capInv, 0));
    const cogs = round2(plans.reduce((n, p) => n + p.cogsInv, 0));
    const expensed = round2(total - capitalized - cogs);
    await postExternalServiceInvoiceToGl(db, { companyId, invoiceId: inv.id, invoiceNo, supplierInvoiceNo: input.supplierInvoiceNo, entryDate: input.supplierInvoiceDate, supplierId: input.supplierId, amount: total, currencyCode: cur, userId, inventoryAmount: capitalized, cogsAmount: cogs });
    await applyCostLoads(db, companyId, inv.id, cur, plans);
    await db.query(`UPDATE external_service_billing_lines SET status='INVOICED', invoice_id=$2, sold_cost_policy=COALESCE($4::text, sold_cost_policy) WHERE company_id=$1 AND id = ANY($3::uuid[])`, [companyId, inv.id, ls.map((l) => l.id), input.soldPolicy ?? null]);
    await recordPartyAuditEvent(db, {
      companyId, userId, partyType: 'SUPPLIER', partyId: input.supplierId,
      action: 'SERVICE_INVOICE_POSTED', categoryGroup: 'FINANCIAL',
      entityType: 'external_service_invoice', entityId: inv.id,
      referenceType: 'EXTERNAL_SERVICE_INVOICE', referenceId: inv.id, referenceNo: invoiceNo,
      status: 'CONFIRMED', amount: total, currencyCode: cur, financialDelta: -total,
      description: `فاتورة خدمات مصنعية ${invoiceNo} (فاتورة مورد ${input.supplierInvoiceNo}) — ${total} ${cur}`,
      after: { invoiceNo, supplierInvoiceNo: input.supplierInvoiceNo, total, currencyCode: cur, lines: ls.length },
      eventKey: `ESI_CR:${inv.id}`,
    });
    out.push({ id: inv.id, invoiceNo, currency: cur, total, lines: ls.length, capitalized, cogs, expensed, parentInvoiceId: input.parentInvoiceId ?? null, rolls: plans });
  }
  return out;
}

const directInput = z.object({
  discount: adjustS.optional(), tax: adjustS.optional(),
  supplierId: uuid, supplierInvoiceNo: z.string().trim().min(1).max(100), supplierInvoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), currencyCode: z.string().trim().min(2).max(8).optional(),
  unlinkedReason: z.string().trim().min(3).max(500), attachments: z.array(attachmentS).max(10).default([]), notes: z.string().trim().max(1000).optional(),
  lines: z.array(z.object({ serviceId: uuid, description: z.string().trim().max(300).optional(), quantity: z.coerce.number().positive().max(1e9), pricingUnit: z.enum(PRICING_UNITS), unitPrice: z.coerce.number().min(0).max(1e9) }).strict()).min(1).max(100),
}).strict();
/** فاتورة خدمات مصنعية مباشرة من المحاسب بلا إرسالية أو استلام مخزني (مع سبب عدم الربط). لا حركة مخزون ولا صنف وهمي ولا تحميل على أتواب. */
export async function createDirectServiceInvoice(db: PoolClient, companyId: string, userId: string, raw: unknown) {
  const i = directInput.parse(raw);
  const sup = await assertSupplier(db, companyId, i.supplierId);
  if (!sup.is_active) fail('المورد غير نشط');
  const branchCurrency = await resolveCompanyDefaultCurrency(db, companyId);
  const cur = String(i.currencyCode || branchCurrency).toUpperCase();
  await assertBranchPricingCurrency(db, companyId, cur);
  if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [cur])).rows.length) fail('العملة غير موجودة');
  const linked = await listSupplierServices(db, companyId, i.supplierId, true);
  for (const l of i.lines) if (!linked.some((x) => x.service_id === l.serviceId)) fail('الخدمة غير مرتبطة بالمورد أو موقوفة');
  const subtotal = round2(i.lines.reduce((n, l) => n + round2(l.quantity * l.unitPrice), 0));
  if (!(subtotal > 0)) fail('إجمالي الفاتورة يجب أن يكون أكبر من صفر');
  const adj = computeInvoiceAdjust(subtotal, i.discount, i.tax);
  const total = adj.net;
  await assertSupplierInvoiceNoFree(db, companyId, i.supplierId, i.supplierInvoiceNo, cur);
  const invoiceNo = await generateSequentialDocumentNo(db, companyId, 'EXTERNAL_SERVICE_INVOICE');
  let inv: { id: string };
  try {
    inv = (await db.query(
      `INSERT INTO external_service_invoices (company_id,invoice_no,supplier_id,supplier_invoice_no,supplier_invoice_date,currency_code,total,attachments,notes,created_by,source,unlinked_reason,subtotal,discount_type,discount_value,discount_amount,tax_type,tax_value,tax_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'DIRECT',$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`, [companyId, invoiceNo, i.supplierId, i.supplierInvoiceNo, i.supplierInvoiceDate, cur, total, JSON.stringify(i.attachments), i.notes || null, userId, i.unlinkedReason, adj.subtotal, adj.discountAmount > 0 ? i.discount!.type : null, adj.discountAmount > 0 ? i.discount!.value : null, adj.discountAmount, adj.taxAmount > 0 ? i.tax!.type : null, adj.taxAmount > 0 ? i.tax!.value : null, adj.taxAmount])).rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23505') fail('فاتورة المورد بهذا الرقم والعملة مسجّلة مسبقاً؛ لا تُكرَّر المديونية', 'DUPLICATE');
    throw e;
  }
  for (const l of i.lines) await db.query(
    `INSERT INTO external_service_direct_lines (company_id,invoice_id,service_id,description,quantity,pricing_unit,unit_price,total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [companyId, inv.id, l.serviceId, l.description || null, l.quantity, l.pricingUnit, l.unitPrice, round2(l.quantity * l.unitPrice)]);
  await postExternalServiceInvoiceToGl(db, { companyId, invoiceId: inv.id, invoiceNo, supplierInvoiceNo: i.supplierInvoiceNo, entryDate: i.supplierInvoiceDate, supplierId: i.supplierId, amount: total, currencyCode: cur, userId, inventoryAmount: 0 });
  await recordPartyAuditEvent(db, {
    companyId, userId, partyType: 'SUPPLIER', partyId: i.supplierId, partyName: sup.name,
    action: 'SERVICE_INVOICE_POSTED', categoryGroup: 'FINANCIAL',
    entityType: 'external_service_invoice', entityId: inv.id,
    referenceType: 'EXTERNAL_SERVICE_INVOICE', referenceId: inv.id, referenceNo: invoiceNo,
    status: 'CONFIRMED', amount: total, currencyCode: cur, financialDelta: -total, reason: i.unlinkedReason,
    description: `فاتورة خدمات مصنعية مباشرة ${invoiceNo} (فاتورة مورد ${i.supplierInvoiceNo}) — ${total} ${cur}`,
    after: { invoiceNo, supplierInvoiceNo: i.supplierInvoiceNo, total, currencyCode: cur, source: 'DIRECT' },
    eventKey: `ESI_CR:${inv.id}`,
  });
  return { id: inv.id as string, invoiceNo, currency: cur, total };
}

/**
 * إلغاء فاتورة خدمات: يُعكس القيد وتعود بنودها «مسعّرة»، ويُعكس تحميل التكلفة على الأتواب.
 * يُرفض إن استُهلك جزء من البضاعة المحمَّل عليها بعد التحميل (بيع/نقل): لا تعديل تلقائي لتكاليف مستهلكة؛ يلزم تسوية يدوية.
 */
export async function voidServiceInvoice(db: PoolClient, companyId: string, userId: string, invoiceId: string) {
  const inv = (await db.query('SELECT * FROM external_service_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE', [invoiceId, companyId])).rows[0];
  if (!inv) fail('الفاتورة غير موجودة', 'NOT_FOUND');
  if (inv.status === 'VOIDED') fail('الفاتورة ملغاة مسبقاً', 'INVALID_STATE');
  const loads = (await db.query(
    `SELECT l.id, l.roll_id, l.reclassified_at, l.delta_per_m::float AS delta, l.remaining_len_m::float AS rem, l.capitalized_amount::float AS cap, r.status, r.length_m::float AS cur_len
       FROM external_service_cost_loads l JOIN fabric_rolls r ON r.id=l.roll_id WHERE l.company_id=$1 AND l.invoice_id=$2 AND l.reversed_at IS NULL FOR UPDATE OF r`, [companyId, invoiceId])).rows;
  for (const l of loads) if (l.cap > 0 && (!CAP_STATUSES.includes(l.status) || Math.abs(l.cur_len - l.rem) > 0.0005)) fail('بيع أو تغيّر جزء من البضاعة المحمَّل عليها بعد تحميل التكلفة؛ لا يمكن إلغاء الفاتورة تلقائياً (استخدم تسوية يدوية)', 'INVALID_STATE');
  await reverseExternalServiceInvoiceGl(db, { companyId, invoiceId, invoiceNo: inv.invoice_no, userId });
  // تسويات التعديل السابقة (إن وُجدت): تُعكس قيودها وتُعاد تكلفة الأتواب التي عدّلتها
  await reverseInvoiceRevisions(db, companyId, userId, invoiceId, inv.invoice_no);
  for (const l of loads) {
    if (l.cap > 0 && l.delta > 0) await db.query('UPDATE fabric_rolls SET unit_cost=GREATEST(0, unit_cost-$3), updated_at=now() WHERE id=$1 AND company_id=$2', [l.roll_id, companyId, l.delta]);
    if (l.reclassified_at) await reverseJournalBySource(db, { companyId, originalSourceType: 'EXTERNAL_JOB_FEE_ADJUSTMENT', originalSourceId: l.id, reversalSourceType: 'EXTERNAL_JOB_FEE_REVERSAL', reversalSourceId: l.id,
      description: `عكس تحميل أجرة مصنعية بعد تسعير الخامة — ${inv.invoice_no}`, userId });
    await db.query('UPDATE external_service_cost_loads SET reversed_at=now() WHERE id=$1', [l.id]);
  }
  await db.query(`UPDATE external_service_invoices SET status='VOIDED', voided_by=$3, voided_at=now() WHERE id=$1 AND company_id=$2`, [invoiceId, companyId, userId]);
  await db.query(`UPDATE external_service_billing_lines SET status='PRICED', invoice_id=NULL, invoice_excluded_at=NULL, invoice_excluded_by=NULL, invoice_excluded_reason=NULL WHERE company_id=$1 AND invoice_id=$2`, [companyId, invoiceId]);
  await recordPartyAuditEvent(db, {
    companyId, userId, partyType: 'SUPPLIER', partyId: String(inv.supplier_id),
    action: 'SERVICE_INVOICE_VOIDED', categoryGroup: 'FINANCIAL',
    entityType: 'external_service_invoice', entityId: invoiceId,
    referenceType: 'EXTERNAL_SERVICE_INVOICE', referenceId: invoiceId, referenceNo: String(inv.invoice_no),
    status: 'VOIDED', amount: Number(inv.total), currencyCode: String(inv.currency_code), financialDelta: Number(inv.total),
    description: `إلغاء فاتورة خدمات مصنعية ${inv.invoice_no} (${inv.total} ${inv.currency_code})`,
    before: { status: 'POSTED', total: Number(inv.total), currencyCode: inv.currency_code },
    after: { status: 'VOIDED' },
    eventKey: `ESI_VD:${invoiceId}`,
  });
}

// ───────────── الموردون الحاليون: تنبيه وربط جماعي (بلا ربط تلقائي بالتخمين) ─────────────
export async function listSuppliersWithoutServices(db: Db, companyId: string) {
  return (await db.query(
    `SELECT s.id, s.name, s.code, (SELECT count(*)::int FROM external_jobs j WHERE j.supplier_id=s.id AND j.company_id=s.company_id AND j.lifecycle_closed_at IS NULL AND j.document_status='CONFIRMED' AND j.job_kind<>'LEGACY_RECEIPT') AS open_jobs
       FROM suppliers s WHERE s.company_id=$1 AND s.is_active AND s.is_processing_party
        AND NOT EXISTS (SELECT 1 FROM supplier_external_services l WHERE l.supplier_id=s.id AND l.is_active) ORDER BY s.name`, [companyId])).rows;
}
/** نظرة شاملة: كل جهات التجهيز (المصابغ) بخدماتها المرتبطة (فعّالة وموقوفة) وأسعارها السارية لكل خدمة. الأسعار تُرجَع فقط لمن له صلاحيتها. */
export async function listProcessingSuppliersOverview(db: Db, companyId: string, withPrices: boolean) {
  const sups = (await db.query(
    `SELECT s.id, s.name, s.code, s.is_active FROM suppliers s
      WHERE s.company_id=$1 AND (s.is_processing_party OR EXISTS (SELECT 1 FROM supplier_external_services l WHERE l.supplier_id=s.id AND l.company_id=s.company_id)) ORDER BY s.is_active DESC, s.name`, [companyId])).rows;
  const links = (await db.query(
    `SELECT l.supplier_id, l.service_id, p.name, p.code, l.is_active AS linked_active FROM supplier_external_services l
       JOIN external_job_preparation_types p ON p.id=l.service_id AND p.company_id=l.company_id WHERE l.company_id=$1 ORDER BY p.sort_order, p.name`, [companyId])).rows;
  const prices = withPrices ? (await db.query(
    `SELECT DISTINCT ON (x.supplier_id, x.service_id, COALESCE(x.fabric_item_id, '${ZERO}'::uuid)) x.supplier_id, x.service_id, x.fabric_item_id, x.unit_price::float AS unit_price, x.currency_code, x.pricing_unit, x.billing_basis, x.effective_from::text AS effective_from
       FROM supplier_service_prices x WHERE x.company_id=$1 AND x.effective_from <= current_date
      ORDER BY x.supplier_id, x.service_id, COALESCE(x.fabric_item_id, '${ZERO}'::uuid), x.effective_from DESC, x.created_at DESC`, [companyId])).rows : [];
  const itemNames = new Map<string, string>(withPrices ? (await db.query(`SELECT id, name FROM fabric_items WHERE company_id=$1 AND id IN (SELECT fabric_item_id FROM supplier_service_prices WHERE company_id=$1 AND fabric_item_id IS NOT NULL)`, [companyId])).rows.map((r: any) => [r.id as string, r.name as string] as [string, string]) : []);
  return sups.map((s) => ({
    ...s,
    services: links.filter((l) => l.supplier_id === s.id).map((l) => ({
      service_id: l.service_id, name: l.name, code: l.code, linked_active: l.linked_active,
      price: withPrices ? (prices.find((p) => p.supplier_id === s.id && p.service_id === l.service_id && !p.fabric_item_id) ?? null) : undefined,
      item_prices: withPrices ? prices.filter((p) => p.supplier_id === s.id && p.service_id === l.service_id && p.fabric_item_id).map((p) => ({ ...p, item_name: itemNames.get(p.fabric_item_id) ?? '' })) : undefined,
    })),
  }));
}

/** ربط خدمات محددة صراحةً بعدة موردين دفعة واحدة (قوائم يختارها المحاسب/المدير؛ لا تخمين). */
export async function bulkLinkSupplierServices(db: Db, companyId: string, userId: string, supplierIds: string[], serviceIds: string[]) {
  if (!supplierIds.length || !serviceIds.length) fail('اختر موردين وخدمات');
  for (const sid of new Set(supplierIds)) await setSupplierServices(db, companyId, userId, sid, [...new Set(serviceIds)].map((serviceId) => ({ serviceId, isActive: true })));
  return { suppliers: new Set(supplierIds).size, services: new Set(serviceIds).size };
}

export async function listServiceInvoices(db: Db, companyId: string, supplierId?: string | null) {
  return (await db.query(
    `SELECT i.id, i.invoice_no, i.source, i.unlinked_reason, i.supplier_id, s.name AS supplier_name, i.supplier_invoice_no, i.supplier_invoice_date::text AS supplier_invoice_date, i.currency_code, i.total::float AS total, i.status, i.revision_no, i.parent_invoice_id, (SELECT pi.invoice_no FROM external_service_invoices pi WHERE pi.id=i.parent_invoice_id) AS parent_invoice_no, i.supplemental_for_job_id, i.supplemental_for_batch_id, i.attachments, i.notes, i.created_at::text AS created_at,
            COALESCE(
              NULLIF((SELECT count(*)::int FROM external_service_billing_lines b WHERE b.invoice_id=i.id AND b.company_id=i.company_id), 0),
              (SELECT count(*)::int FROM external_job_services sv WHERE sv.job_id=i.supplemental_for_job_id AND sv.company_id=i.company_id)
            ) AS lines
       FROM external_service_invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.company_id=$1 AND ($2::uuid IS NULL OR i.supplier_id=$2) ORDER BY i.created_at DESC LIMIT 300`, [companyId, supplierId ?? null])).rows;
}

// ───────────── كشف المصنعية داخل ملف المورد ─────────────
export async function supplierExternalSummary(db: Db, companyId: string, supplierId: string, opts: { from?: string | null; to?: string | null; financial: boolean }) {
  const sup = await assertSupplier(db, companyId, supplierId);
  await syncBillingLines(db, companyId, { supplierId });
  const from = opts.from ?? '1900-01-01', to = opts.to ?? '2999-12-31';
  const jobs = (await db.query(
    `SELECT j.id, j.job_no, j.job_kind, j.sent_date::text AS sent_date, j.due_date::text AS due_date, j.lifecycle_closed_at IS NOT NULL AS closed, j.inventory_completed_at IS NOT NULL AS inventory_done, j.legacy_billing_status,
            COALESCE((SELECT sum(l.sent_length_m)::float FROM external_job_lines l WHERE l.job_id=j.id AND l.company_id=j.company_id AND l.line_status<>'CANCELLED'),0) AS sent_m,
            COALESCE((SELECT sum(a.length_m)::float FROM external_job_return_allocations a WHERE a.job_id=j.id AND a.company_id=j.company_id),0) AS returned_m,
            COALESCE((SELECT sum(s.amount_m)::float FROM external_job_settlements s WHERE s.job_id=j.id AND s.company_id=j.company_id AND s.kind='SHORTAGE'),0) AS shortage_m,
            COALESCE((SELECT sum(s.amount_m)::float FROM external_job_settlements s WHERE s.job_id=j.id AND s.company_id=j.company_id AND s.kind='EXCESS'),0) AS excess_m,
            COALESCE((
              SELECT sum(GREATEST(0::numeric,
                l.sent_length_m
                + COALESCE((SELECT sum(s.amount_m) FROM external_job_settlements s WHERE s.source_line_id=l.id AND s.company_id=l.company_id AND s.kind='EXCESS'),0)
                - COALESCE((SELECT sum(a.length_m) FROM external_job_return_allocations a WHERE a.source_line_id=l.id AND a.company_id=l.company_id),0)
                - COALESCE((SELECT sum(s.amount_m) FROM external_job_settlements s WHERE s.source_line_id=l.id AND s.company_id=l.company_id AND s.kind='SHORTAGE'),0)
              ))::float
                FROM external_job_lines l WHERE l.job_id=j.id AND l.company_id=j.company_id AND l.line_status<>'CANCELLED'
            ),0) AS calc_remaining_m,
            COALESCE((SELECT sum(q.length_m)::float FROM external_job_return_lines q WHERE q.job_id=j.id AND q.company_id=j.company_id),0) AS received_m,
            (SELECT count(*)::int FROM external_job_return_batches b WHERE b.job_id=j.id AND b.company_id=j.company_id) AS batches,
            (SELECT string_agg(DISTINCT js.name, '، ') FROM external_job_services js WHERE js.job_id=j.id) AS services,
            (SELECT COALESCE(sum(l.sent_length_m * COALESCE(p.default_waste_pct,0) / 100.0)::float,0) FROM external_job_lines l LEFT JOIN external_job_preparation_types p ON p.id=j.preparation_type_id WHERE l.job_id=j.id AND l.company_id=j.company_id AND l.line_status<>'CANCELLED') AS expected_waste_m
       FROM external_jobs j WHERE j.company_id=$1 AND j.supplier_id=$2 AND j.document_status='CONFIRMED' AND j.job_kind IN ('PROCESSING','LEGACY_RECEIPT','YARN_JOB') AND j.sent_date BETWEEN $3::date AND $4::date ORDER BY j.sent_date DESC, j.job_no DESC LIMIT 500`, [companyId, supplierId, from, to])).rows
    .map((j) => ({ ...j, remaining_m: j.job_kind === 'LEGACY_RECEIPT' || j.job_kind === 'YARN_JOB' ? null : round3(Math.max(0, Number(j.calc_remaining_m ?? 0))),
      late: !j.closed && j.job_kind !== 'LEGACY_RECEIPT' && j.job_kind !== 'YARN_JOB' && j.due_date != null && j.due_date < todayYmd() }));
  const open = jobs.filter((j) => j.job_kind === 'PROCESSING' && !j.closed);
  const defects = (await db.query(
    `SELECT count(*) FILTER (WHERE q.defective)::int AS defective, count(*) FILTER (WHERE q.defective AND q.resolution='REWORK')::int AS rework, count(*) FILTER (WHERE q.defective AND q.resolution IS NULL)::int AS unresolved, count(*)::int AS total
       FROM external_job_return_lines q JOIN external_jobs j ON j.id=q.job_id WHERE q.company_id=$1 AND j.supplier_id=$2`, [companyId, supplierId])).rows[0];
  const billing = (await db.query(
    `SELECT status, count(*)::int AS n FROM external_service_billing_lines WHERE company_id=$1 AND supplier_id=$2 GROUP BY status`, [companyId, supplierId])).rows;
  const services = await listSupplierServices(db, companyId, supplierId);
  const out: Record<string, unknown> = {
    supplier: { id: sup.id, name: sup.name, isProcessingParty: sup.is_processing_party },
    categories: (await db.query('SELECT c.id, c.name FROM supplier_category_links l JOIN supplier_categories c ON c.id=l.category_id WHERE l.supplier_id=$1 AND l.company_id=$2 ORDER BY c.sort_order, c.name', [supplierId, companyId])).rows,
    services, jobs,
    totals: {
      openJobs: open.length, closedJobs: jobs.filter((j) => j.closed).length, legacyReceipts: jobs.filter((j) => j.job_kind === 'LEGACY_RECEIPT').length, partialReceipts: open.filter((j) => Number(j.received_m) > 0).length,
      goodsAtSupplierM: round3(open.reduce((n, j) => n + Number(j.remaining_m ?? 0), 0)), lateJobs: open.filter((j) => j.late).length,
      expectedWasteM: round3(jobs.reduce((n, j) => n + Number(j.expected_waste_m), 0)), actualShortageM: round3(jobs.reduce((n, j) => n + Number(j.shortage_m), 0)),
    },
    quality: defects, billingCounts: Object.fromEntries(billing.map((b) => [b.status, b.n])), statementPath: `/suppliers/statement?supplierId=${supplierId}`,
  };
  if (opts.financial) {
    const money = (sql: string) => db.query(sql, [companyId, supplierId, from, to]).then((r) => r.rows);
    const base = `FROM external_service_billing_lines b JOIN external_jobs j ON j.id=b.job_id JOIN external_job_services js ON js.id=b.job_service_id LEFT JOIN fabric_items i ON i.id=b.fabric_item_id
      LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id WHERE b.company_id=$1 AND b.supplier_id=$2 AND b.status IN ('PRICED','INVOICED') AND COALESCE(bt.received_at::date, j.sent_date) BETWEEN $3::date AND $4::date`;
    out.prices = await listSupplierPrices(db, companyId, supplierId);
    out.costByService = await money(`SELECT js.name AS service, b.currency_code AS currency, b.pricing_unit AS unit, sum(b.total)::float AS total, sum(b.billable_qty)::float AS qty, CASE WHEN sum(b.billable_qty)>0 THEN (sum(b.total)/sum(b.billable_qty))::float END AS avg_unit_cost ${base} GROUP BY 1,2,3 ORDER BY 1`);
    out.costByItem = await money(`SELECT COALESCE(i.name,'—') AS item, b.currency_code AS currency, sum(b.total)::float AS total ${base} GROUP BY 1,2 ORDER BY 3 DESC LIMIT 50`);
    out.costByMonth = await money(`SELECT to_char(COALESCE(bt.received_at, j.sent_date::timestamptz),'YYYY-MM') AS month, b.currency_code AS currency, sum(b.total)::float AS total ${base} GROUP BY 1,2 ORDER BY 1`);
    out.invoiced = await money(`SELECT currency_code AS currency, sum(total) FILTER (WHERE status='POSTED')::float AS total, count(*) FILTER (WHERE status='POSTED')::int AS n FROM external_service_invoices WHERE company_id=$1 AND supplier_id=$2 AND supplier_invoice_date BETWEEN $3::date AND $4::date GROUP BY 1 ORDER BY 1`);
    out.pendingAmounts = await money(`SELECT currency_code AS currency, sum(total)::float AS total FROM external_service_billing_lines WHERE company_id=$1 AND supplier_id=$2 AND status='PRICED' AND $3::date IS NOT NULL AND $4::date IS NOT NULL GROUP BY 1 ORDER BY 1`);
    out.invoices = await listServiceInvoices(db, companyId, supplierId);
  }
  return out;
}

// ───────────── مؤشرات لوحة الإدارة ─────────────
export async function externalMfgIndicators(db: Db, companyId: string, financial: boolean) {
  await syncBillingLines(db, companyId);
  const goods = (await db.query(
    `SELECT s.id AS supplier_id, s.name AS supplier, round(sum(GREATEST(0, x.remaining_m))::numeric,1)::float AS remaining_m, count(*)::int AS open_jobs,
            count(*) FILTER (WHERE x.due_date IS NOT NULL AND x.due_date < current_date)::int AS late_jobs
       FROM (SELECT j.id, j.supplier_id, j.due_date,
              COALESCE((
                SELECT sum(GREATEST(0::numeric,
                  l.sent_length_m
                  + COALESCE((SELECT sum(s2.amount_m) FROM external_job_settlements s2 WHERE s2.source_line_id=l.id AND s2.company_id=l.company_id AND s2.kind='EXCESS'),0)
                  - COALESCE((SELECT sum(a.length_m) FROM external_job_return_allocations a WHERE a.source_line_id=l.id AND a.company_id=l.company_id),0)
                  - COALESCE((SELECT sum(s2.amount_m) FROM external_job_settlements s2 WHERE s2.source_line_id=l.id AND s2.company_id=l.company_id AND s2.kind='SHORTAGE'),0)
                ))::float
                  FROM external_job_lines l WHERE l.job_id=j.id AND l.company_id=j.company_id AND l.line_status<>'CANCELLED'
              ),0) AS remaining_m
             FROM external_jobs j WHERE j.company_id=$1 AND j.document_status='CONFIRMED' AND j.job_kind='PROCESSING' AND j.lifecycle_closed_at IS NULL) x
       JOIN suppliers s ON s.id=x.supplier_id GROUP BY s.id, s.name ORDER BY 3 DESC LIMIT 30`, [companyId])).rows;
  const counts = (await db.query(
    `SELECT count(DISTINCT b.batch_id) FILTER (WHERE b.status='PENDING')::int AS receipts_pending_pricing, count(*) FILTER (WHERE b.status='PENDING')::int AS lines_pending, count(*) FILTER (WHERE b.status='PRICED')::int AS priced_not_invoiced,
            count(*) FILTER (WHERE b.status IN ('PENDING','PRICED'))::int AS unbilled_services FROM external_service_billing_lines b WHERE b.company_id=$1`, [companyId])).rows[0];
  const late = (await db.query(
    `SELECT j.id, j.job_no, s.name AS supplier, j.due_date::text AS due_date FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id
      WHERE j.company_id=$1 AND j.document_status='CONFIRMED' AND j.job_kind='PROCESSING' AND j.lifecycle_closed_at IS NULL AND j.due_date < current_date ORDER BY j.due_date LIMIT 30`, [companyId])).rows;
  const rating = (await db.query(
    `SELECT s.id AS supplier_id, s.name AS supplier, count(DISTINCT j.id)::int AS jobs,
            COALESCE(sum(q.length_m) FILTER (WHERE q.defective AND COALESCE(q.resolution,'')<>'ACCEPT'),0)::float AS defective_m, COALESCE(sum(q.length_m),0)::float AS received_m,
            (SELECT COALESCE(sum(st.amount_m),0)::float FROM external_job_settlements st JOIN external_jobs j2 ON j2.id=st.job_id WHERE j2.supplier_id=s.id AND j2.company_id=$1 AND st.kind='SHORTAGE') AS shortage_m,
            (SELECT COALESCE(sum(l.sent_length_m),0)::float FROM external_job_lines l JOIN external_jobs j3 ON j3.id=l.job_id WHERE j3.supplier_id=s.id AND j3.company_id=$1 AND l.line_status<>'CANCELLED') AS sent_m,
            count(DISTINCT j.id) FILTER (WHERE j.due_date IS NOT NULL AND j.lifecycle_closed_at IS NOT NULL AND j.lifecycle_closed_at::date <= j.due_date)::int AS on_time,
            count(DISTINCT j.id) FILTER (WHERE j.due_date IS NOT NULL AND j.lifecycle_closed_at IS NOT NULL)::int AS closed_with_due
       FROM suppliers s JOIN external_jobs j ON j.supplier_id=s.id AND j.company_id=$1 AND j.document_status='CONFIRMED' AND j.job_kind IN ('PROCESSING','LEGACY_RECEIPT','YARN_JOB')
       LEFT JOIN external_job_return_lines q ON q.job_id=j.id AND q.company_id=$1 WHERE s.company_id=$1 GROUP BY s.id, s.name ORDER BY s.name LIMIT 50`, [companyId])).rows
    .map((r) => ({ supplierId: r.supplier_id, supplier: r.supplier, jobs: r.jobs, defectPct: r.received_m > 0 ? round2((r.defective_m / r.received_m) * 100) : null, shortagePct: r.sent_m > 0 ? round2((r.shortage_m / r.sent_m) * 100) : null, onTimePct: r.closed_with_due > 0 ? round2((r.on_time / r.closed_with_due) * 100) : null }));
  const out: Record<string, unknown> = { goodsBySupplier: goods, counts, late, rating, financial };
  if (financial) {
    out.unbilledAmounts = (await db.query(`SELECT currency_code AS currency, sum(total)::float AS total FROM external_service_billing_lines WHERE company_id=$1 AND status='PRICED' GROUP BY 1 ORDER BY 1`, [companyId])).rows;
    out.costBySupplierService = (await db.query(
      `SELECT s.name AS supplier, js.name AS service, b.currency_code AS currency, sum(b.total)::float AS total, CASE WHEN sum(b.billable_qty)>0 THEN (sum(b.total)/sum(b.billable_qty))::float END AS avg_unit_cost, b.pricing_unit AS unit
         FROM external_service_billing_lines b JOIN suppliers s ON s.id=b.supplier_id JOIN external_job_services js ON js.id=b.job_service_id WHERE b.company_id=$1 AND b.status IN ('PRICED','INVOICED') GROUP BY 1,2,3,6 ORDER BY 1,2 LIMIT 200`, [companyId])).rows;
    out.priceComparison = (await db.query(
      `SELECT p.name AS service, s.name AS supplier, x.unit_price::float AS unit_price, x.currency_code AS currency, x.pricing_unit AS unit
         FROM (SELECT DISTINCT ON (supplier_id, service_id) * FROM supplier_service_prices WHERE company_id=$1 AND fabric_item_id IS NULL AND effective_from <= current_date ORDER BY supplier_id, service_id, effective_from DESC, created_at DESC) x
         JOIN external_job_preparation_types p ON p.id=x.service_id JOIN suppliers s ON s.id=x.supplier_id ORDER BY p.name, x.unit_price LIMIT 300`, [companyId])).rows;
  }
  return out;
}

/** عدد السن لكل إرسالية وخامة (قابل للتعديل)؛ يُحدِّث السعر المقترح لبنود الفوترة المعلّقة فقط. */
export async function setJobToothCount(db: PoolClient, companyId: string, userId: string, jobId: string, raw: unknown) {
  const input = z.object({ items: z.array(z.object({ fabricItemId: uuid, toothCount: z.coerce.number().finite().positive().max(100000).nullable() }).strict()).min(1).max(100) }).strict().parse(raw);
  const job = (await db.query('SELECT id, job_kind, fee_posted_at FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE', [jobId, companyId])).rows[0];
  if (!job) fail('المهمة غير موجودة', 'NOT_FOUND');
  for (const it of input.items) {
    if (!(await db.query('SELECT 1 FROM fabric_items WHERE id=$1 AND company_id=$2', [it.fabricItemId, companyId])).rows.length) fail('الخامة غير موجودة', 'NOT_FOUND');
    if (it.toothCount == null) await db.query('DELETE FROM external_job_tooth_counts WHERE job_id=$1 AND fabric_item_id=$2 AND company_id=$3', [jobId, it.fabricItemId, companyId]);
    else await db.query(`INSERT INTO external_job_tooth_counts(company_id, job_id, fabric_item_id, tooth_count, updated_by) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (job_id, fabric_item_id) DO UPDATE SET tooth_count=EXCLUDED.tooth_count, updated_by=EXCLUDED.updated_by, updated_at=now()`, [companyId, jobId, it.fabricItemId, it.toothCount, userId]);
  }
  await syncBillingLines(db, companyId, { jobId });
  return (await db.query('SELECT t.fabric_item_id, i.name AS item_name, t.tooth_count::float AS tooth_count FROM external_job_tooth_counts t JOIN fabric_items i ON i.id=t.fabric_item_id WHERE t.job_id=$1 AND t.company_id=$2 ORDER BY i.name', [jobId, companyId])).rows;
}
export async function listJobToothCounts(db: Db, companyId: string, jobId: string) {
  return (await db.query('SELECT t.fabric_item_id, i.name AS item_name, t.tooth_count::float AS tooth_count FROM external_job_tooth_counts t JOIN fabric_items i ON i.id=t.fabric_item_id WHERE t.job_id=$1 AND t.company_id=$2 ORDER BY i.name', [jobId, companyId])).rows;
}
