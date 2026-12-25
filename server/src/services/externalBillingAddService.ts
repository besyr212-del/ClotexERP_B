import type { PoolClient } from 'pg';
import { z } from 'zod';
import { insertAuditLog } from './auditLogService.js';
import {
  canCancelInvoiceService,
  canCreateBillingInvoice,
  canEditBilling,
  canManageCatalog,
  canReviseServiceInvoice,
} from './externalMfgAccess.js';
import {
  assertBranchPricingCurrency,
  createServiceInvoices,
  listSupplierServices,
  planCostLoads,
  resolveSupplierPrice,
  supplierOpeningBalance,
  type LoadPlan,
  type PricingUnit,
  type SoldCostPolicy,
} from './externalMfgService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';

type Db = Pick<PoolClient, 'query'>;
type Actor = { sub: string; companyId: string; role?: string; customPerms?: boolean; matrix?: string[] };

const PRICING_UNITS = ['METER', 'KG', 'ROLL', 'FIXED'] as const;
const uuid = z.string().uuid();
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const fail = (message: string, code = 'VALIDATION', extra?: Record<string, unknown>): never => {
  throw Object.assign(new Error(message), { code, ...extra });
};

export const serviceScopeSchema = z.object({
  type: z.enum(['DOC', 'ITEM', 'COLOR', 'ROLLS']),
  itemIds: z.array(uuid).max(500).optional(),
  colorIds: z.array(uuid).max(500).optional(),
  includeNoColor: z.boolean().optional(),
  rollIds: z.array(uuid).max(2000).optional(),
  barcodes: z.array(z.string().trim().min(1).max(100)).max(2000).optional(),
}).strict();
export type ServiceScopeInput = z.infer<typeof serviceScopeSchema>;

export const addBillingServiceSchema = z.object({
  requestId: uuid.optional(),
  jobId: uuid,
  batchId: uuid.optional().nullable(),
  serviceId: uuid.optional().nullable(),
  manualServiceName: z.string().trim().min(2, 'اسم الخدمة اليدوية حرفان على الأقل').max(120).optional().nullable(),
  saveToCatalog: z.boolean().optional(),
  scope: serviceScopeSchema,
  pricingUnit: z.enum(PRICING_UNITS),
  billableQty: z.coerce.number().positive('الكمية المستحقة يجب أن تكون أكبر من صفر').max(999999999).optional().nullable(),
  overrideReason: z.string().trim().max(500).optional().nullable(),
  unitPrice: z.coerce.number().min(0).max(1e9).optional().nullable(),
  currencyCode: z.string().trim().min(2).max(8).optional().nullable(),
  saveAsSupplierPrice: z.boolean().optional(),
  reason: z.string().trim().min(3, 'سبب إضافة الخدمة مطلوب (3 أحرف على الأقل)').max(500),
  confirmDuplicate: z.boolean().optional(),
  soldPolicy: z.enum(['EXPENSE', 'COGS']).optional(),
  mode: z.enum(['PENDING_LINE', 'SUPPLEMENTAL_INVOICE', 'REVISE_INVOICE']).default('PENDING_LINE'),
  // خيارات الفاتورة التكميلية
  parentInvoiceId: uuid.optional().nullable(),
  supplierInvoiceNo: z.string().trim().min(1).max(100).optional().nullable(),
  supplierInvoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  invoiceNotes: z.string().trim().max(1000).optional().nullable(),
  discount: z.object({ type: z.enum(['FIXED', 'PERCENT']), value: z.coerce.number().min(0).max(1e9) }).optional().nullable(),
  tax: z.object({ type: z.enum(['FIXED', 'PERCENT']), value: z.coerce.number().min(0).max(1e9) }).optional().nullable(),
  acknowledgeUnknownBilling: z.boolean().optional(),
  acknowledgeOpeningBalance: z.boolean().optional(),
  // خيارات تعديل فاتورة معتمدة قائمة
  targetInvoiceId: uuid.optional().nullable(),
  expectedRevision: z.coerce.number().int().min(0).optional().nullable(),
}).strict();
export type AddBillingServiceInput = z.infer<typeof addBillingServiceSchema>;

export interface DocRoll {
  id: string;
  return_line_id: string;
  batch_id: string;
  barcode: string;
  original_barcode: string | null;
  item_id: string;
  item_name: string;
  design_code: string | null;
  internal_code: string | null;
  color_id: string | null;
  color_name: string | null;
  color_code: string | null;
  original_len_m: number;
  weight_kg: number | null;
  current_len_m: number;
  status: string;
  unit_cost: number | null;
  currency_code: string | null;
  defective: boolean;
  lot_no: string | null;
}

export interface DuplicateServiceMatch {
  id: string;
  serviceName: string;
  status: string;
  origin: string;
  scopeType: string;
  pricingUnit: PricingUnit;
  billableQty: number;
  unitPrice: number | null;
  currencyCode: string | null;
  total: number | null;
  invoiceId: string | null;
  invoiceNo: string | null;
  excludeNote: string | null;
  addedReason: string | null;
  overlapRollCount: number;
  overlapBarcodes: string[];
}

export async function loadDocumentJobAndRolls(
  db: Db,
  companyId: string,
  jobId: string,
  batchId?: string | null,
) {
  const job = (await db.query<{
    id: string; job_no: string; job_kind: string; qty_unit: 'M' | 'KG';
    supplier_id: string; supplier_name: string; legacy_dispatch_no: string | null;
    legacy_billing_status: string | null; legacy_billing_note: string | null; sent_date: string | null;
  }>(
    `SELECT j.id, j.job_no, j.job_kind, j.qty_unit, j.supplier_id, s.name AS supplier_name,
            j.legacy_dispatch_no, j.legacy_billing_status, j.legacy_billing_note, j.sent_date::text AS sent_date
       FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id
      WHERE j.id=$1 AND j.company_id=$2`,
    [jobId, companyId],
  )).rows[0];
  if (!job) fail('مستند المصنعية غير موجود', 'NOT_FOUND');

  let batch: { id: string; dye_paper_no: string | null; received_at: string | null; receipt_no: string | null } | null = null;
  if (batchId) {
    batch = (await db.query<{ id: string; dye_paper_no: string | null; received_at: string | null; receipt_no: string | null }>(
      `SELECT bt.id, bt.dye_paper_no, bt.received_at::text AS received_at,
              (SELECT sl.slip_no FROM intake_dispatch_slips sl WHERE sl.return_batch_id=bt.id AND sl.company_id=bt.company_id ORDER BY sl.created_at LIMIT 1) AS receipt_no
         FROM external_job_return_batches bt
        WHERE bt.id=$1 AND bt.job_id=$2 AND bt.company_id=$3`,
      [batchId, jobId, companyId],
    )).rows[0] ?? null;
    if (!batch) fail('دفعة الاستلام غير تابعة لهذه المصنعية', 'NOT_FOUND');
  }

  const params: unknown[] = [companyId, jobId];
  let batchSql = '';
  if (batchId) {
    params.push(batchId);
    batchSql = ` AND rl.batch_id=$${params.length}`;
  }
  const rolls = (await db.query<DocRoll>(
    `SELECT fr.id, rl.id AS return_line_id, rl.batch_id, fr.barcode, rl.original_barcode,
            fr.item_id, fi.name AS item_name, fi.design_code, fi.internal_code,
            fr.color_id, fc.name_ar AS color_name, fc.color_code,
            rl.length_m::float AS original_len_m, rl.weight_kg::float AS weight_kg,
            fr.length_m::float AS current_len_m, fr.status,
            fr.unit_cost::float AS unit_cost, fr.currency_code, rl.defective,
            NULLIF(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END), '') AS lot_no
       FROM external_job_return_lines rl
       JOIN fabric_rolls fr ON fr.id=rl.result_roll_id AND fr.company_id=rl.company_id
       JOIN fabric_items fi ON fi.id=fr.item_id
       LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      WHERE rl.company_id=$1 AND rl.job_id=$2${batchSql}
      ORDER BY fi.name, fc.name_ar NULLS LAST, fr.barcode`,
    params,
  )).rows;

  return { job, batch, rolls };
}

export async function resolveDocumentRolls(
  db: Db,
  companyId: string,
  jobId: string,
  batchId: string | null,
  scope: ServiceScopeInput,
  preloadedRolls?: DocRoll[],
) {
  const rolls = preloadedRolls ?? (await loadDocumentJobAndRolls(db, companyId, jobId, batchId)).rolls;
  if (!rolls.length) fail('لا توجد أتواب مستلمة لهذا المستند لتطبيق الخدمة عليها');

  let targetRolls: DocRoll[] = [];
  if (scope.type === 'DOC') {
    targetRolls = rolls;
  } else if (scope.type === 'ITEM') {
    const ids = [...new Set(scope.itemIds ?? [])];
    if (!ids.length) fail('اختر خامة واحدة على الأقل');
    const known = new Set(rolls.map((r) => r.item_id));
    for (const id of ids) if (!known.has(id)) fail('إحدى الخامات المحددة غير موجودة في هذا المستند');
    const idSet = new Set(ids);
    targetRolls = rolls.filter((r) => idSet.has(r.item_id));
  } else if (scope.type === 'COLOR') {
    const cIds = [...new Set(scope.colorIds ?? [])];
    const allowNoColor = Boolean(scope.includeNoColor);
    if (!cIds.length && !allowNoColor) fail('اختر لوناً واحداً على الأقل');
    const itemFilter = scope.itemIds?.length ? new Set(scope.itemIds) : null;
    const cSet = new Set(cIds);
    targetRolls = rolls.filter((r) => {
      if (itemFilter && !itemFilter.has(r.item_id)) return false;
      return r.color_id ? cSet.has(r.color_id) : allowNoColor;
    });
    if (!targetRolls.length) fail('لا توجد أتواب مطابقة للألوان المحددة في هذا المستند');
  } else {
    const rIds = [...new Set(scope.rollIds ?? [])];
    const codes = [...new Set((scope.barcodes ?? []).map((x) => x.trim()).filter(Boolean))];
    if (!rIds.length && !codes.length) fail('حدّد توباً واحداً على الأقل بالاختيار أو بالباركود');
    const byId = new Map(rolls.map((r) => [r.id, r]));
    const byCode = new Map<string, DocRoll>();
    for (const r of rolls) {
      byCode.set(r.barcode.toLowerCase(), r);
      if (r.original_barcode) byCode.set(r.original_barcode.toLowerCase(), r);
    }
    const chosen = new Map<string, DocRoll>();
    const missing: string[] = [];
    for (const id of rIds) {
      const r = byId.get(id);
      if (!r) missing.push(id);
      else chosen.set(r.id, r);
    }
    for (const code of codes) {
      const r = byCode.get(code.toLowerCase());
      if (!r) missing.push(code);
      else chosen.set(r.id, r);
    }
    if (missing.length) fail(`أتواب غير موجودة في هذا المستند: ${missing.slice(0, 10).join('، ')}`);
    targetRolls = [...chosen.values()];
  }

  if (!targetRolls.length) fail('لم يُعثر على أتواب ضمن النطاق المحدد');
  const itemIds = [...new Set(targetRolls.map((r) => r.item_id))];
  const colorIds = [...new Set(targetRolls.map((r) => r.color_id).filter((x): x is string => Boolean(x)))];
  return {
    targetRolls,
    itemIds,
    colorIds,
    singleItemId: itemIds.length === 1 ? itemIds[0] : null,
  };
}

export function computeQtyForUnit(qtyUnit: 'M' | 'KG', pricingUnit: PricingUnit, rolls: DocRoll[]) {
  if (qtyUnit === 'KG' && pricingUnit === 'METER') {
    fail('هذه المصنعية بوحدة الكيلوغرام؛ لا يمكن التسعير بالمتر ولا يتم تحويل تلقائي بين المتر والكيلوغرام');
  }
  if (pricingUnit === 'ROLL') return { computedQty: rolls.length, warning: null as string | null };
  if (pricingUnit === 'FIXED') return { computedQty: 1, warning: null as string | null };
  if (pricingUnit === 'METER') {
    return { computedQty: round3(rolls.reduce((n, r) => n + r.original_len_m, 0)), warning: null as string | null };
  }
  // KG
  if (qtyUnit === 'KG') {
    // في مهام الكيلو (N-0199)، length_m على التوب الراجع يخزّن الكيلوغرامات نفسها.
    return { computedQty: round3(rolls.reduce((n, r) => n + r.original_len_m, 0)), warning: null as string | null };
  }
  const missingW = rolls.filter((r) => r.weight_kg == null || r.weight_kg <= 0).length;
  if (missingW > 0) {
    return {
      computedQty: null as number | null,
      warning: `${missingW} من الأتواب المحددة بلا وزن مسجّل؛ أدخل الكمية المستحقة بالكيلو يدوياً مع السبب (لا تحويل تلقائي من المتر إلى الكيلو)`,
    };
  }
  return { computedQty: round3(rolls.reduce((n, r) => n + (r.weight_kg ?? 0), 0)), warning: null as string | null };
}

export async function resolveServiceChoice(
  db: Db,
  companyId: string,
  supplierId: string,
  jobKind: string,
  user: Actor,
  choice: { serviceId?: string | null; manualServiceName?: string | null; saveToCatalog?: boolean },
  opts: { allowWrite: boolean },
): Promise<{ serviceId: string | null; name: string; isManual: boolean }> {
  const isYarn = jobKind === 'YARN_JOB';
  const hasId = Boolean(choice.serviceId);
  const manualName = (choice.manualServiceName ?? '').trim();
  if (!hasId && !manualName) fail('اختر خدمة من القائمة أو أدخل اسم خدمة يدوية');
  if (hasId && manualName) fail('اختر خدمة من الدليل أو أدخل اسماً يدوياً، لا الاثنين معاً');

  if (hasId) {
    const svc = (await db.query<{ id: string; name: string; is_active: boolean; domain: string }>(
      'SELECT id, name, is_active, domain FROM external_job_preparation_types WHERE id=$1 AND company_id=$2',
      [choice.serviceId, companyId],
    )).rows[0];
    if (!svc) fail('الخدمة غير موجودة في دليل الخدمات', 'NOT_FOUND');
    if (!svc.is_active) fail('الخدمة موقوفة في الدليل');
    if (!isYarn && svc.domain === 'YARN') fail('هذه الخدمة خاصة بالخيوط ولا تُستخدم في مصنعية الأقمشة');
    if (isYarn && svc.domain === 'FABRIC') fail('هذه الخدمة خاصة بالأقمشة ولا تُستخدم في مصنعية الخيوط');
    return { serviceId: svc.id, name: svc.name, isManual: false };
  }

  // خدمة يدوية
  const existingCat = (await db.query<{ id: string; name: string; is_active: boolean; domain: string }>(
    'SELECT id, name, is_active, domain FROM external_job_preparation_types WHERE company_id=$1 AND lower(name)=lower($2)',
    [companyId, manualName],
  )).rows[0];

  if (choice.saveToCatalog) {
    if (!canManageCatalog(user)) {
      fail('حفظ الخدمة في الدليل العام وربطها بالمورد يتطلب صلاحية إدارة دليل الخدمات (external.service_catalog:edit)', 'FORBIDDEN');
    }
    if (existingCat) {
      if (!existingCat.is_active) fail(`الخدمة «${existingCat.name}» موجودة في الدليل ولكنها موقوفة`);
      if (!isYarn && existingCat.domain === 'YARN') fail(`الخدمة «${existingCat.name}» خاصة بالخيوط`);
      if (isYarn && existingCat.domain === 'FABRIC') fail(`الخدمة «${existingCat.name}» خاصة بالأقمشة`);
      if (opts.allowWrite) {
        await db.query(
          `INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active, added_by)
           VALUES ($1,$2,$3,true,$4) ON CONFLICT (supplier_id, service_id) DO UPDATE SET is_active=true`,
          [companyId, supplierId, existingCat.id, user.sub],
        );
      }
      return { serviceId: existingCat.id, name: existingCat.name, isManual: false };
    }
    if (!opts.allowWrite) {
      return { serviceId: null, name: manualName, isManual: true };
    }
    const domain = isYarn ? 'YARN' : 'FABRIC';
    const created = (await db.query<{ id: string; name: string }>(
      `INSERT INTO external_job_preparation_types (company_id, name, sort_order, domain)
       VALUES ($1,$2,100,$3) RETURNING id, name`,
      [companyId, manualName, domain],
    )).rows[0];
    await db.query(
      `INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active, added_by)
       VALUES ($1,$2,$3,true,$4) ON CONFLICT (supplier_id, service_id) DO UPDATE SET is_active=true`,
      [companyId, supplierId, created.id, user.sub],
    );
    return { serviceId: created.id, name: created.name, isManual: false };
  }

  // خدمة يدوية على هذا المستند فقط (لا تعدّل دليل الخدمات ولا ربط المورد)
  return { serviceId: null, name: manualName, isManual: true };
}

async function getBillingLineRollIds(
  db: Db,
  companyId: string,
  line: { id: string; origin: string; job_id: string; job_service_id: string; batch_id: string | null; fabric_item_id: string | null },
): Promise<Array<{ roll_id: string; barcode: string }>> {
  if (line.origin === 'BILLING_ADDED') {
    return (await db.query<{ roll_id: string; barcode: string }>(
      `SELECT br.roll_id, r.barcode
         FROM external_service_billing_rolls br JOIN fabric_rolls r ON r.id=br.roll_id AND r.company_id=br.company_id
        WHERE br.company_id=$1 AND br.billing_line_id=$2 ORDER BY r.barcode`,
      [companyId, line.id],
    )).rows;
  }
  return (await db.query<{ roll_id: string; barcode: string }>(
    `SELECT q.result_roll_id AS roll_id, r.barcode
       FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
      WHERE q.company_id=$1 AND q.job_id=$2 AND ($3::uuid IS NULL OR q.batch_id=$3) AND ($4::uuid IS NULL OR r.item_id=$4)
        AND (EXISTS (SELECT 1 FROM external_job_return_line_services x WHERE x.return_line_id=q.id AND x.service_id=$5)
             OR (NOT EXISTS (SELECT 1 FROM external_job_return_line_services x2 WHERE x2.return_line_id=q.id)
                 AND EXISTS (SELECT 1 FROM external_job_return_services bs WHERE bs.batch_id=q.batch_id AND bs.service_id=$5)))
      ORDER BY r.barcode`,
    [companyId, line.job_id, line.batch_id, line.fabric_item_id, line.job_service_id],
  )).rows;
}

export async function findDuplicateServices(
  db: Db,
  companyId: string,
  jobId: string,
  batchId: string | null,
  serviceId: string | null,
  serviceName: string,
  targetRollIds: string[],
): Promise<DuplicateServiceMatch[]> {
  const rows = (await db.query<{
    id: string; status: string; origin: string; scope_type: string;
    job_id: string; job_service_id: string; batch_id: string | null; fabric_item_id: string | null;
    effective_service_id: string | null; service_name: string;
    pricing_unit: PricingUnit; billable_qty: string; unit_price: string | null;
    currency_code: string | null; total: string | null;
    invoice_id: string | null; invoice_no: string | null;
    exclude_note: string | null; added_reason: string | null;
  }>(
    `SELECT b.id, b.status, b.origin, b.scope_type, b.job_id, b.job_service_id, b.batch_id, b.fabric_item_id,
            COALESCE(b.approved_service_id, js.service_id) AS effective_service_id,
            COALESCE(ap.name, js.name) AS service_name,
            b.pricing_unit, b.billable_qty, b.unit_price, b.currency_code, b.total,
            b.invoice_id, inv.invoice_no, b.exclude_note, b.added_reason
       FROM external_service_billing_lines b
       JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id
       LEFT JOIN external_service_invoices inv ON inv.id=b.invoice_id
      WHERE b.company_id=$1 AND b.job_id=$2
        AND ($3::uuid IS NULL OR b.batch_id=$3 OR b.batch_id IS NULL)
      ORDER BY b.created_at, b.id`,
    [companyId, jobId, batchId],
  )).rows;

  const targetSet = new Set(targetRollIds);
  const nameKey = serviceName.trim().toLowerCase();
  const out: DuplicateServiceMatch[] = [];
  for (const r of rows) {
    const matchById = serviceId && r.effective_service_id && r.effective_service_id === serviceId;
    const matchByName = r.service_name.trim().toLowerCase() === nameKey;
    if (!matchById && !matchByName) continue;
    const lineRolls = await getBillingLineRollIds(db, companyId, r);
    const overlap = lineRolls.filter((x) => targetSet.has(x.roll_id));
    out.push({
      id: r.id,
      serviceName: r.service_name,
      status: r.status,
      origin: r.origin,
      scopeType: r.scope_type,
      pricingUnit: r.pricing_unit,
      billableQty: Number(r.billable_qty),
      unitPrice: r.unit_price == null ? null : Number(r.unit_price),
      currencyCode: r.currency_code,
      total: r.total == null ? null : Number(r.total),
      invoiceId: r.invoice_id,
      invoiceNo: r.invoice_no,
      excludeNote: r.exclude_note,
      addedReason: r.added_reason,
      overlapRollCount: overlap.length,
      overlapBarcodes: overlap.slice(0, 15).map((x) => x.barcode),
    });
  }
  return out;
}

export async function getBillingDocumentContext(
  db: Db,
  companyId: string,
  user: Actor,
  f: { jobId: string; batchId?: string | null },
) {
  const { job, batch, rolls } = await loadDocumentJobAndRolls(db, companyId, f.jobId, f.batchId ?? null);

  // ملخص الخامات والألوان المتاحة في هذا المستند
  const itemsMap = new Map<string, { itemId: string; itemName: string; designCode: string | null; internalCode: string | null; rollCount: number; totalQty: number; totalWeightKg: number }>();
  const colorsMap = new Map<string, { colorId: string | null; colorName: string; colorCode: string | null; itemIds: string[]; rollCount: number; totalQty: number; totalWeightKg: number }>();
  for (const r of rolls) {
    const it = itemsMap.get(r.item_id) ?? { itemId: r.item_id, itemName: r.item_name, designCode: r.design_code, internalCode: r.internal_code, rollCount: 0, totalQty: 0, totalWeightKg: 0 };
    it.rollCount += 1;
    it.totalQty = round3(it.totalQty + r.original_len_m);
    it.totalWeightKg = round3(it.totalWeightKg + (r.weight_kg ?? 0));
    itemsMap.set(r.item_id, it);

    const cKey = r.color_id ?? '__NO_COLOR__';
    const col = colorsMap.get(cKey) ?? { colorId: r.color_id, colorName: r.color_name ?? 'بلا لون', colorCode: r.color_code, itemIds: [], rollCount: 0, totalQty: 0, totalWeightKg: 0 };
    if (!col.itemIds.includes(r.item_id)) col.itemIds.push(r.item_id);
    col.rollCount += 1;
    col.totalQty = round3(col.totalQty + r.original_len_m);
    col.totalWeightKg = round3(col.totalWeightKg + (r.weight_kg ?? 0));
    colorsMap.set(cKey, col);
  }

  const linesRaw = (await db.query<{
    id: string; status: string; origin: string; scope_type: string;
    job_id: string; job_service_id: string; batch_id: string | null; fabric_item_id: string | null;
    service_name: string; service_catalog_id: string | null; pricing_unit: PricingUnit;
    billable_qty: string; unit_price: string | null; currency_code: string | null; total: string | null;
    invoice_id: string | null; invoice_no: string | null; exclude_note: string | null; added_reason: string | null;
    is_manual_service: boolean; duplicate_confirmed: boolean;
  }>(
    `SELECT b.id, b.status, b.origin, b.scope_type, b.job_id, b.job_service_id, b.batch_id, b.fabric_item_id,
            COALESCE(ap.name, js.name) AS service_name, COALESCE(b.approved_service_id, js.service_id) AS service_catalog_id,
            b.pricing_unit, b.billable_qty, b.unit_price, b.currency_code, b.total,
            b.invoice_id, inv.invoice_no, b.exclude_note, b.added_reason, b.is_manual_service, b.duplicate_confirmed
       FROM external_service_billing_lines b
       JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_preparation_types ap ON ap.id=b.approved_service_id
       LEFT JOIN external_service_invoices inv ON inv.id=b.invoice_id
      WHERE b.company_id=$1 AND b.job_id=$2 AND ($3::uuid IS NULL OR b.batch_id=$3 OR b.batch_id IS NULL)
      ORDER BY b.created_at, b.id`,
    [companyId, f.jobId, f.batchId ?? null],
  )).rows;

  const existingLines = [];
  for (const l of linesRaw) {
    const lr = await getBillingLineRollIds(db, companyId, l);
    existingLines.push({
      id: l.id,
      status: l.status,
      origin: l.origin,
      scopeType: l.scope_type,
      serviceName: l.service_name,
      serviceCatalogId: l.service_catalog_id,
      pricingUnit: l.pricing_unit,
      billableQty: Number(l.billable_qty),
      unitPrice: l.unit_price == null ? null : Number(l.unit_price),
      currencyCode: l.currency_code,
      total: l.total == null ? null : Number(l.total),
      invoiceId: l.invoice_id,
      invoiceNo: l.invoice_no,
      excludeNote: l.exclude_note,
      addedReason: l.added_reason,
      isManualService: l.is_manual_service,
      duplicateConfirmed: l.duplicate_confirmed,
      rollIds: lr.map((x) => x.roll_id),
      rollCount: lr.length,
    });
  }

  const postedInvoices = (await db.query(
    `SELECT DISTINCT inv.id, inv.invoice_no, inv.supplier_invoice_no, inv.supplier_invoice_date::text AS supplier_invoice_date,
            inv.currency_code, inv.total::float AS total, inv.revision_no, inv.status, inv.parent_invoice_id, inv.created_at,
            (SELECT pi.invoice_no FROM external_service_invoices pi WHERE pi.id=inv.parent_invoice_id) AS parent_invoice_no
       FROM external_service_billing_lines b
       JOIN external_service_invoices inv ON inv.id=b.invoice_id
      WHERE b.company_id=$1 AND b.job_id=$2 AND ($3::uuid IS NULL OR b.batch_id=$3 OR b.batch_id IS NULL)
        AND inv.status='POSTED'
      ORDER BY inv.created_at DESC`,
    [companyId, f.jobId, f.batchId ?? null],
  )).rows;

  const isYarn = job.job_kind === 'YARN_JOB';
  const supServices = (await listSupplierServices(db, companyId, job.supplier_id, true))
    .filter((s) => (isYarn ? s.domain !== 'FABRIC' : s.domain !== 'YARN'));
  const catalogServices = (await db.query<{ id: string; name: string; code: string | null; domain: string }>(
    `SELECT id, name, code, domain FROM external_job_preparation_types
      WHERE company_id=$1 AND is_active=true AND domain IN ($2, 'BOTH')
      ORDER BY sort_order, name`,
    [companyId, isYarn ? 'YARN' : 'FABRIC'],
  )).rows;

  const openingBalances = job.job_kind === 'LEGACY_RECEIPT'
    ? await supplierOpeningBalance(db, companyId, job.supplier_id)
    : [];

  return {
    document: {
      jobId: job.id,
      jobNo: job.job_no,
      jobKind: job.job_kind,
      qtyUnit: job.qty_unit,
      supplierId: job.supplier_id,
      supplierName: job.supplier_name,
      batchId: batch?.id ?? null,
      receiptNo: batch?.receipt_no ?? null,
      supplierPaperNo: batch?.dye_paper_no ?? job.legacy_dispatch_no ?? null,
      receivedAt: batch?.received_at ?? job.sent_date ?? null,
      legacyBillingStatus: job.legacy_billing_status,
      legacyBillingNote: job.legacy_billing_note,
      postedInvoices,
    },
    rolls,
    items: [...itemsMap.values()],
    colors: [...colorsMap.values()],
    existingLines,
    supplierServices: supServices.map((s) => ({ id: s.service_id, name: s.name, domain: s.domain })),
    catalogServices,
    openingBalances,
    permissions: {
      canAddService: canEditBilling(user),
      canCreateInvoice: canCreateBillingInvoice(user),
      canManageCatalog: canManageCatalog(user),
      canReviseInvoice: canReviseServiceInvoice(user),
      canCancelService: canCancelInvoiceService(user),
    },
  };
}

function summarizePlans(plans: LoadPlan[], total: number) {
  const inventory = round2(plans.reduce((n, p) => n + p.capInv, 0));
  const cogs = round2(plans.reduce((n, p) => n + p.cogsInv, 0));
  const expense = round2(total - inventory - cogs);
  return { inventory, cogs, expense, ap: total };
}

/** معاينة الأثر المالي والمخزني والـ GL قبل الحفظ (بلا أي كتابة في قاعدة البيانات). */
export async function previewAddedService(
  db: PoolClient,
  companyId: string,
  user: Actor,
  raw: unknown,
) {
  const input = addBillingServiceSchema.parse(raw);
  const { job, batch, rolls } = await loadDocumentJobAndRolls(db, companyId, input.jobId, input.batchId ?? null);
  const svc = await resolveServiceChoice(db, companyId, job.supplier_id, job.job_kind, user, {
    serviceId: input.serviceId,
    manualServiceName: input.manualServiceName,
    saveToCatalog: input.saveToCatalog,
  }, { allowWrite: false });
  const resolved = await resolveDocumentRolls(db, companyId, job.id, batch?.id ?? null, input.scope, rolls);
  const qtyRes = computeQtyForUnit(job.qty_unit, input.pricingUnit, resolved.targetRolls);
  const billableQty = input.billableQty ?? qtyRes.computedQty;
  const qtyWarning = qtyRes.warning;
  if (billableQty == null || !(billableQty > 0)) {
    return {
      okToProceed: false,
      qtyWarning: qtyWarning ?? 'أدخل الكمية المستحقة',
      service: svc,
      targetRollCount: resolved.targetRolls.length,
      computedQty: qtyRes.computedQty,
      duplicates: await findDuplicateServices(db, companyId, job.id, batch?.id ?? null, svc.serviceId, svc.name, resolved.targetRolls.map((r) => r.id)),
      suggestedPrice: svc.serviceId ? await resolveSupplierPrice(db, companyId, job.supplier_id, svc.serviceId, resolved.singleItemId) : null,
      glExpensePolicy: null,
      glCogsPolicy: null,
      rollsPreview: [],
    };
  }

  const duplicates = await findDuplicateServices(db, companyId, job.id, batch?.id ?? null, svc.serviceId, svc.name, resolved.targetRolls.map((r) => r.id));
  const suggested = svc.serviceId ? await resolveSupplierPrice(db, companyId, job.supplier_id, svc.serviceId, resolved.singleItemId) : null;
  const currency = (input.currencyCode || suggested?.currencyCode || 'USD').toUpperCase();
  const unitPrice = input.unitPrice ?? suggested?.unitPrice ?? 0;
  const subtotal = round2(billableQty * unitPrice);
  const adjTotal = (() => {
    if (!(subtotal > 0)) return 0;
    const d = input.discount && input.discount.value > 0 ? round2(input.discount.type === 'PERCENT' ? (subtotal * input.discount.value) / 100 : input.discount.value) : 0;
    const after = round2(Math.max(0, subtotal - d));
    const t = input.tax && input.tax.value > 0 ? round2(input.tax.type === 'PERCENT' ? (after * input.tax.value) / 100 : input.tax.value) : 0;
    return round2(after + t);
  })();

  // معاينة توزيع التكلفة على الأتواب المحددة داخل SAVEPOINT يُتراجع عنه فوراً
  const soldPolicy: SoldCostPolicy = input.soldPolicy ?? (input.mode === 'REVISE_INVOICE' ? 'COGS' : 'EXPENSE');
  let plansExpense: LoadPlan[] = [];
  let plansCogs: LoadPlan[] = [];
  const totalForLoad = adjTotal > 0 ? adjTotal : subtotal;
  if (totalForLoad > 0) {
    // محاكاة حصة كل توب بنفس دالة planCostLoads عبر إنشاء بند مؤقت داخل savepoint متراجَع عنه
    const sp = 'sp_prev_' + Math.random().toString(36).slice(2, 10);
    await db.query(`SAVEPOINT ${sp}`);
    try {
      const jsId = (await db.query<{ id: string }>(
        `INSERT INTO external_job_services (company_id, job_id, name, quantity, basis, service_id, scope_type, scope_item_id, added_at_billing, is_manual_service)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9) RETURNING id`,
        [companyId, job.id, svc.name, Math.max(billableQty, 0.001), input.pricingUnit, svc.serviceId,
          input.scope.type === 'DOC' ? 'JOB' : input.scope.type, resolved.singleItemId, svc.isManual],
      )).rows[0].id;
      const bId = (await db.query<{ id: string }>(
        `INSERT INTO external_service_billing_lines (company_id, supplier_id, job_id, job_service_id, fabric_item_id, batch_id, pricing_unit, billing_basis, rolls, received_qty, accepted_qty, billable_qty, unit_price, currency_code, total, status, origin, scope_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'AGREED',$8,$9,$9,$9,$10,$11,$12,'PENDING','BILLING_ADDED',$13) RETURNING id`,
        [companyId, job.supplier_id, job.id, jsId, resolved.singleItemId, batch?.id ?? null, input.pricingUnit, resolved.targetRolls.length, billableQty, unitPrice, currency, totalForLoad, input.scope.type],
      )).rows[0].id;
      for (const r of resolved.targetRolls) {
        await db.query(
          `INSERT INTO external_service_billing_rolls (company_id, billing_line_id, return_line_id, roll_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [companyId, bId, r.return_line_id, r.id],
        );
      }
      const lineRow = { id: bId, job_id: job.id, job_service_id: jsId, fabric_item_id: resolved.singleItemId, batch_id: batch?.id ?? null, pricing_unit: input.pricingUnit, total: String(totalForLoad), currency_code: currency, origin: 'BILLING_ADDED' };
      plansExpense = await planCostLoads(db, companyId, currency, [lineRow], { soldPolicy: 'EXPENSE', forUpdate: false });
      plansCogs = await planCostLoads(db, companyId, currency, [lineRow], { soldPolicy: 'COGS', forUpdate: false });
    } finally {
      await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    }
  }

  const activePlans = soldPolicy === 'COGS' ? plansCogs : plansExpense;
  return {
    okToProceed: true,
    qtyWarning,
    service: svc,
    qtyUnit: job.qty_unit,
    targetRollCount: resolved.targetRolls.length,
    computedQty: qtyRes.computedQty,
    billableQty,
    currency,
    unitPrice,
    subtotal,
    total: totalForLoad,
    soldPolicy,
    duplicates,
    suggestedPrice: suggested,
    glExpensePolicy: summarizePlans(plansExpense, totalForLoad),
    glCogsPolicy: summarizePlans(plansCogs, totalForLoad),
    gl: summarizePlans(activePlans, totalForLoad),
    rollsPreview: activePlans.map((p) => ({
      rollId: p.rollId,
      barcode: p.barcode ?? '',
      itemName: p.itemName ?? null,
      colorName: p.colorName ?? null,
      originalQty: p.originalQty,
      remainingLenM: p.remaining,
      soldPct: p.soldPct,
      share: p.share,
      capInv: p.capInv,
      cogsInv: p.cogsInv,
      expInv: p.expInv,
      reason: p.reason,
      rollCurrency: p.rollCcy,
      rateUsed: p.rate,
      unitCostBefore: p.before,
      unitCostAfter: p.after,
      deltaPerM: p.delta,
    })),
  };
}

/**
 * إنشاء بند الخدمة المضافة بعد الاستلام (external_job_services + external_service_billing_lines + external_service_billing_rolls)
 * دون المساس بسجلات الاستلام الأصلية أو external_job_return_line_services أو إرساليات المخزون.
 */
export async function insertScopedAddedBillingLine(
  db: PoolClient,
  companyId: string,
  user: Actor,
  opts: {
    jobId: string;
    batchId: string | null;
    supplierId: string;
    jobKind: string;
    qtyUnit: 'M' | 'KG';
    serviceId?: string | null;
    manualServiceName?: string | null;
    saveToCatalog?: boolean;
    scope: ServiceScopeInput;
    pricingUnit: PricingUnit;
    billableQty?: number | null;
    overrideReason?: string | null;
    unitPrice?: number | null;
    currencyCode?: string | null;
    saveAsSupplierPrice?: boolean;
    reason: string;
    confirmDuplicate?: boolean;
    soldPolicy?: SoldCostPolicy;
    requestId?: string | null;
    status: 'PENDING' | 'PRICED' | 'INVOICED';
    invoiceId?: string | null;
  },
) {
  const svc = await resolveServiceChoice(db, companyId, opts.supplierId, opts.jobKind, user, {
    serviceId: opts.serviceId,
    manualServiceName: opts.manualServiceName,
    saveToCatalog: opts.saveToCatalog,
  }, { allowWrite: true });

  const resolved = await resolveDocumentRolls(db, companyId, opts.jobId, opts.batchId, opts.scope);
  const qtyRes = computeQtyForUnit(opts.qtyUnit, opts.pricingUnit, resolved.targetRolls);
  const rawFinalQty = opts.billableQty != null ? round3(opts.billableQty) : qtyRes.computedQty;
  if (rawFinalQty == null || !(rawFinalQty > 0)) {
    return fail(qtyRes.warning ?? 'الكمية المستحقة يجب أن تكون أكبر من صفر');
  }
  const finalQty: number = rawFinalQty;
  const qtyChanged = qtyRes.computedQty != null && Math.abs(finalQty - qtyRes.computedQty) > 0.0005;
  const overrideReason = opts.overrideReason?.trim() || (qtyChanged ? opts.reason : null);
  if (qtyChanged && (!overrideReason || overrideReason.length < 3)) {
    fail('سبب تعديل الكمية المستحقة عن المحسوبة من الأتواب مطلوب (3 أحرف على الأقل)');
  }
  if (qtyRes.computedQty == null && (!overrideReason || overrideReason.length < 3)) {
    fail('سبب إدخال الكمية يدوياً مطلوب (3 أحرف على الأقل)');
  }

  const duplicates = await findDuplicateServices(
    db, companyId, opts.jobId, opts.batchId,
    svc.serviceId, svc.name, resolved.targetRolls.map((r) => r.id),
  );
  if (duplicates.length > 0 && !opts.confirmDuplicate) {
    fail(
      `الخدمة «${svc.name}» مسجلة مسبقاً على هذا المستند (${duplicates.length} بند) — راجع التحذير وأكّد التكرار المقصود مع السبب`,
      'DUPLICATE_SERVICE_WARNING',
      { existingLines: duplicates },
    );
  }

  const branchCurrency = await resolveCompanyDefaultCurrency(db, companyId);
  const suggested = svc.serviceId ? await resolveSupplierPrice(db, companyId, opts.supplierId, svc.serviceId, resolved.singleItemId ?? null) : null;
  const suggestedCurrency = (branchCurrency === 'EGP' ? 'EGP' : suggested?.currencyCode) ?? branchCurrency;

  let unitPrice: number | null = opts.unitPrice ?? null;
  let currencyCode: string = (opts.currencyCode ? opts.currencyCode.toUpperCase() : null) ?? suggestedCurrency;
  let total: number | null = null;
  await assertBranchPricingCurrency(db, companyId, currencyCode);
  if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [currencyCode])).rows.length) {
    currencyCode = branchCurrency;
  }
  if (opts.status === 'PRICED' || opts.status === 'INVOICED') {
    if (unitPrice == null || unitPrice < 0) return fail('أدخل سعر الوحدة لاعتماد/فوترة الخدمة');
    if (!currencyCode) return fail('اختر العملة');
    const ccy: string = currencyCode;
    const price: number = unitPrice;
    await assertBranchPricingCurrency(db, companyId, ccy);
    if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [ccy])).rows.length) return fail('العملة غير موجودة');
    total = round2(finalQty * price);
    if (total > 9999999999.99) return fail('إجمالي البند يتجاوز الحد المسموح');
  }

  const effQty = qtyRes.computedQty ?? finalQty;

  const jobServiceId = (await db.query<{ id: string }>(
    `INSERT INTO external_job_services
       (company_id, job_id, name, quantity, basis, service_id, scope_type, scope_item_id, added_at_receipt, added_at_billing, added_by, added_at, added_reason, billing_request_id, is_manual_service)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,true,$9,now(),$10,$11,$12) RETURNING id`,
    [
      companyId, opts.jobId, svc.name, Math.max(finalQty, 0.001), opts.pricingUnit, svc.serviceId,
      opts.scope.type === 'DOC' ? 'JOB' : opts.scope.type, resolved.singleItemId,
      user.sub, opts.reason.trim(), opts.requestId ?? null, svc.isManual,
    ],
  )).rows[0].id;

  const billingLineId = (await db.query<{ id: string }>(
    `INSERT INTO external_service_billing_lines
       (company_id, supplier_id, job_id, job_service_id, fabric_item_id, batch_id, pricing_unit, billing_basis,
        rolls, sent_qty, received_qty, accepted_qty, defective_qty, billable_qty, override_reason,
        suggested_price, suggested_currency, unit_price, currency_code, total, status, invoice_id,
        priced_by, priced_at, origin, scope_type, scope_item_ids, scope_color_ids, roll_count_selected,
        is_manual_service, added_reason, added_by, added_at, billing_request_id,
        duplicate_confirmed, duplicate_of_line_ids, sold_cost_policy)
     VALUES
       ($1,$2,$3,$4,$5,$6,$7,'AGREED',
        $8,NULL,$9,$9,0,$10,$11,
        $12,$13,$14,$15,$16,$17,$18,
        $19,$20,'BILLING_ADDED',$21,$22,$23,$8,
        $24,$25,$26,now(),$27,
        $28,$29,$30) RETURNING id`,
    [
      companyId, opts.supplierId, opts.jobId, jobServiceId, resolved.singleItemId, opts.batchId, opts.pricingUnit,
      resolved.targetRolls.length, effQty, finalQty, overrideReason,
      suggested?.unitPrice ?? null, suggestedCurrency, unitPrice, currencyCode, total, opts.status, opts.invoiceId ?? null,
      (opts.status === 'PRICED' || opts.status === 'INVOICED') ? user.sub : null,
      (opts.status === 'PRICED' || opts.status === 'INVOICED') ? new Date() : null,
      opts.scope.type,
      resolved.itemIds.length ? resolved.itemIds : null,
      resolved.colorIds.length ? resolved.colorIds : null,
      svc.isManual, opts.reason.trim(), user.sub, opts.requestId ?? null,
      duplicates.length > 0 && Boolean(opts.confirmDuplicate),
      duplicates.length > 0 ? duplicates.map((d) => d.id) : null,
      opts.soldPolicy ?? null,
    ],
  )).rows[0].id;

  for (const r of resolved.targetRolls) {
    await db.query(
      `INSERT INTO external_service_billing_rolls (company_id, billing_line_id, return_line_id, roll_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT (billing_line_id, roll_id) DO NOTHING`,
      [companyId, billingLineId, r.return_line_id, r.id],
    );
  }

  await recordPartyAuditEvent(db, {
    companyId,
    userId: user.sub,
    partyType: 'SUPPLIER',
    partyId: opts.supplierId,
    action: 'BILLING_SERVICE_ADDED',
    categoryGroup: 'FINANCIAL',
    entityType: 'external_service_billing_line',
    entityId: billingLineId,
    referenceType: opts.invoiceId ? 'EXTERNAL_SERVICE_INVOICE' : 'EXTERNAL_JOB',
    referenceId: opts.invoiceId ?? opts.jobId,
    referenceNo: null,
    status: opts.status === 'INVOICED' ? 'CONFIRMED' : 'ACTIVE',
    amount: total ?? null,
    currencyCode: currencyCode ?? null,
    reason: opts.reason.trim(),
    description: `إضافة خدمة فوترة «${svc.name}» (${resolved.targetRolls.length} ثوب)`,
    after: { service: svc.name, pricingUnit: opts.pricingUnit, billableQty: finalQty, unitPrice, currencyCode, total, status: opts.status },
    extra: {
      jobId: opts.jobId, batchId: opts.batchId, service: svc.name, serviceId: svc.serviceId, isManual: svc.isManual,
      scopeType: opts.scope.type, rollCount: resolved.targetRolls.length, barcodes: resolved.targetRolls.slice(0, 30).map((r) => r.barcode),
      pricingUnit: opts.pricingUnit, billableQty: finalQty, unitPrice, currencyCode, total, status: opts.status,
      duplicateConfirmed: duplicates.length > 0 && Boolean(opts.confirmDuplicate),
      duplicateOfIds: duplicates.map((d) => d.id), soldPolicy: opts.soldPolicy ?? null, invoiceId: opts.invoiceId ?? null,
    },
  });

  return {
    billingLineId,
    jobServiceId,
    service: svc,
    resolved,
    qty: finalQty,
    computedQty: qtyRes.computedQty,
    unitPrice,
    currencyCode,
    total,
    duplicates,
  };
}

/**
 * إضافة خدمة ناقصة بعد الاستلام (حفظ كبند بانتظار التسعير/مسعّر، أو إصدار فاتورة تكميلية مرتبطة بالمستند الأصلي).
 * (مسار REVISE_INVOICE يُدار عبر reviseServiceInvoice في مسار التوجيه لمنع الاعتماد الدائري).
 */
export async function addBillingService(db: PoolClient, companyId: string, user: Actor, raw: unknown) {
  const input = addBillingServiceSchema.parse(raw);
  if (!canEditBilling(user)) fail('إضافة خدمة بعد الاستلام تتطلب صلاحية external.billing:edit', 'FORBIDDEN');
  if (input.mode === 'SUPPLEMENTAL_INVOICE' && !canCreateBillingInvoice(user)) {
    fail('إصدار فاتورة تكميلية يتطلب صلاحية إنشاء/اعتماد فواتير المصنعية (external.billing:create أو approve)', 'FORBIDDEN');
  }
  if (input.mode === 'REVISE_INVOICE') {
    if (!canReviseServiceInvoice(user)) fail('تعديل فاتورة معتمدة يتطلب صلاحية external.invoice_edit:edit', 'FORBIDDEN');
    fail('استخدم مسار تعديل الفاتورة المعتمدة لهذا الخيار', 'INVALID_STATE');
  }

  // منع التكرار الناتج عن الضغط مرتين أو إعادة الإرسال (idempotency)
  if (input.requestId) {
    const existing = (await db.query<{ id: string; status: string; invoice_id: string | null; job_service_id: string; billable_qty: string; total: string | null; currency_code: string | null }>(
      `SELECT id, status, invoice_id, job_service_id, billable_qty, total, currency_code
         FROM external_service_billing_lines WHERE company_id=$1 AND billing_request_id=$2`,
      [companyId, input.requestId],
    )).rows[0];
    if (existing) {
      return {
        duplicate: true,
        billingLineId: existing.id,
        jobServiceId: existing.job_service_id,
        status: existing.status,
        invoiceId: existing.invoice_id,
        billableQty: Number(existing.billable_qty),
        total: existing.total == null ? null : Number(existing.total),
        currencyCode: existing.currency_code,
      };
    }
  }

  const { job, batch } = await loadDocumentJobAndRolls(db, companyId, input.jobId, input.batchId ?? null);
  const wantPrice = input.unitPrice != null && input.unitPrice >= 0 && Boolean(input.currencyCode);
  const isSupp = input.mode === 'SUPPLEMENTAL_INVOICE';
  if (isSupp) {
    if (!input.supplierInvoiceNo) fail('رقم فاتورة المورد مطلوب لإصدار الفاتورة التكميلية');
    if (!input.supplierInvoiceDate) fail('تاريخ فاتورة المورد مطلوب لإصدار الفاتورة التكميلية');
    if (input.unitPrice == null || input.unitPrice < 0 || !input.currencyCode) fail('السعر والعملة مطلوبان لإصدار الفاتورة التكميلية');
  }

  const inserted = await insertScopedAddedBillingLine(db, companyId, user, {
    jobId: job.id,
    batchId: batch?.id ?? null,
    supplierId: job.supplier_id,
    jobKind: job.job_kind,
    qtyUnit: job.qty_unit,
    serviceId: input.serviceId,
    manualServiceName: input.manualServiceName,
    saveToCatalog: input.saveToCatalog,
    scope: input.scope,
    pricingUnit: input.pricingUnit,
    billableQty: input.billableQty,
    overrideReason: input.overrideReason,
    unitPrice: input.unitPrice,
    currencyCode: input.currencyCode,
    saveAsSupplierPrice: input.saveAsSupplierPrice,
    reason: input.reason,
    confirmDuplicate: input.confirmDuplicate,
    soldPolicy: input.soldPolicy ?? 'EXPENSE',
    requestId: input.requestId ?? null,
    status: (isSupp || wantPrice) ? 'PRICED' : 'PENDING',
  });

  if (input.saveAsSupplierPrice && inserted.service.serviceId && inserted.unitPrice != null && inserted.currencyCode) {
    const { addSupplierPrice } = await import('./externalMfgService.js');
    await addSupplierPrice(db, companyId, user.sub, job.supplier_id, {
      serviceId: inserted.service.serviceId,
      fabricItemId: inserted.resolved.singleItemId,
      unitPrice: inserted.unitPrice,
      currencyCode: inserted.currencyCode,
      pricingUnit: input.pricingUnit,
      billingBasis: 'AGREED',
    });
  }

  let supplementalInvoice = null;
  if (isSupp) {
    const created = await createServiceInvoices(db, companyId, user.sub, {
      supplierId: job.supplier_id,
      supplierInvoiceNo: input.supplierInvoiceNo!,
      supplierInvoiceDate: input.supplierInvoiceDate!,
      lineIds: [inserted.billingLineId],
      notes: input.invoiceNotes || input.reason,
      discount: input.discount ?? undefined,
      tax: input.tax ?? undefined,
      soldPolicy: input.soldPolicy ?? 'EXPENSE',
      parentInvoiceId: input.parentInvoiceId ?? null,
      supplementalForJobId: job.id,
      supplementalForBatchId: batch?.id ?? null,
      acknowledgeUnknownBilling: input.acknowledgeUnknownBilling,
      acknowledgeOpeningBalance: input.acknowledgeOpeningBalance,
    });
    supplementalInvoice = created[0] ?? null;
  }

  return {
    duplicate: false,
    billingLineId: inserted.billingLineId,
    jobServiceId: inserted.jobServiceId,
    serviceName: inserted.service.name,
    rollCount: inserted.resolved.targetRolls.length,
    billableQty: inserted.qty,
    unitPrice: inserted.unitPrice,
    currencyCode: inserted.currencyCode,
    total: inserted.total,
    status: isSupp ? 'INVOICED' : wantPrice ? 'PRICED' : 'PENDING',
    duplicateConfirmed: inserted.duplicates.length > 0 && Boolean(input.confirmDuplicate),
    invoice: supplementalInvoice,
  };
}
