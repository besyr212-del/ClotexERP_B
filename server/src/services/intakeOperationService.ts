import type { PoolClient } from 'pg';
import { createDraftSalesInvoiceForRolls } from './draftSaleFromRollsService.js';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { createProcessingExternalJob } from './externalJobService.js';
import { validateAndBuildReturnDraft, type CreateReturnBody } from './returnInvoiceDraftValidation.js';
import { getSourceSalesInvoiceForReturn } from './returnInvoiceEligibilityService.js';
import { snapshotReturnSalesRep } from './salesRepService.js';
import { createSalesInvoice, resolveInvoiceRate } from './salesInvoiceService.js';
import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { todayYmd, assertMovementDateNotFuture } from '../utils/businessDate.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

const createIntakeOperationSchema = z.object({
  // اختياري فقط عند actionType='RETURN' (الجهة الفعلية عميل لا مورّد) — يبقى
  // إلزامياً لكل الإجراءات الأخرى، يُتحقَّق منه صراحة بالأسفل.
  supplierId: z.string().uuid('المورد مطلوب').optional().nullable(),
  warehouseId: z.string().uuid('المستودع مطلوب'),
  actionType: z.enum(['PROCESSING', 'STOCK', 'RETURN', 'PURCHASE']),
  customerId: z.string().uuid().optional().nullable(),
  fabricStage: z.enum(['RAW', 'FINISHED']).optional().nullable(),
  preparationTypeId: z.string().uuid().optional().nullable(),
  // المرتجع فقط: إما فاتورة بيع أصلية من البرنامج، أو رقم فاتورة خارجية (مرجع نصي). لا الاثنان معاً.
  originalSalesInvoiceId: z.string().uuid().optional().nullable(),
  externalInvoiceNo: z.string().trim().max(100).optional().nullable(),
  // تاريخ الحركة (يحدده المستخدم؛ الافتراضي اليوم) — منفصل عن تاريخ التسجيل الفعلي created_at
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
});

/** عند actionType='STOCK' فقط — الأتواب المُحدَّدة للبيع (بسعرها لكل منها)
 * وعميل واحد لها جميعاً؛ تُبنى منها فاتورة بيع واحدة حقيقية عند الإنهاء.
 * الأتواب غير المذكورة هنا تذهب لإرسالية المخزون كالمعتاد. */
const finalizeStockSaleSchema = z.object({
  customerId: z.string().uuid(),
  lines: z.array(z.object({
    rollId: z.string().uuid(),
    unitPrice: z.coerce.number().nonnegative().default(0),
  })).min(1),
});

export type IntakeOperationRow = {
  id: string;
  company_id: string;
  order_no: string;
  supplier_id: string | null;
  warehouse_id: string;
  action_type: 'PROCESSING' | 'STOCK' | 'RETURN' | 'PURCHASE';
  customer_id: string | null;
  fabric_stage: 'RAW' | 'FINISHED' | null;
  preparation_type_id: string | null;
  status: 'DRAFT' | 'COMPLETED' | 'VOID';
  result_external_job_id: string | null;
  result_dispatch_slip_id: string | null;
  result_return_invoice_id: string | null;
  result_sales_invoice_id: string | null;
  original_sales_invoice_id: string | null;
  external_invoice_no: string | null;
  created_at: string;
  updated_at: string;
};

export async function createIntakeOperation(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  raw: unknown,
): Promise<IntakeOperationRow> {
  const input = createIntakeOperationSchema.parse(raw);

  if (input.actionType === 'RETURN' && !input.customerId) {
    throw Object.assign(new Error('إجراء "مرتجع" يتطلب اختيار عميل'), { code: 'VALIDATION' });
  }
  if (input.actionType === 'PROCESSING' && (!input.fabricStage || !input.preparationTypeId)) {
    throw Object.assign(
      new Error('إجراء "مصنعية" يتطلب مرحلة الخامة ونوع التجهيز'),
      { code: 'VALIDATION' },
    );
  }
  // "مرتجع": الجهة الفعلية عميل لا مورّد — المورّد غير مطلوب ولا يُتحقَّق منه
  // إطلاقاً بهذه الحالة. كل الإجراءات الأخرى تبقى تتطلب مورّداً كما كانت.
  if (input.actionType !== 'RETURN' && !input.supplierId) {
    throw Object.assign(new Error('المورد مطلوب'), { code: 'VALIDATION' });
  }

  if (input.actionType !== 'RETURN') {
    const supplierRow = await client.query<{ is_active: boolean; is_processing_party: boolean }>(
      `SELECT is_active, is_processing_party FROM suppliers WHERE id=$1 AND company_id=$2`,
      [input.supplierId, companyId],
    );
    if (!supplierRow.rows.length) throw Object.assign(new Error('المورد غير موجود'), { code: 'NOT_FOUND' });
    if (!supplierRow.rows[0].is_active) throw Object.assign(new Error('المورد غير نشط'), { code: 'VALIDATION' });
    if (input.actionType === 'PROCESSING' && !supplierRow.rows[0].is_processing_party) {
      throw Object.assign(new Error('هذا المورد ليس جهة تجهيز (مصبغة/مطبعة)'), { code: 'VALIDATION' });
    }
  }

  const whRow = await client.query<{ is_active: boolean; fabric_stage: string | null }>(
    `SELECT is_active, fabric_stage FROM warehouses WHERE id=$1 AND company_id=$2`,
    [input.warehouseId, companyId],
  );
  if (!whRow.rows.length) throw Object.assign(new Error('المستودع غير موجود'), { code: 'NOT_FOUND' });
  if (!whRow.rows[0].is_active) throw Object.assign(new Error('المستودع غير نشط'), { code: 'VALIDATION' });
  if (input.actionType === 'PROCESSING' && whRow.rows[0].fabric_stage !== input.fabricStage) {
    const current = whRow.rows[0].fabric_stage;
    throw Object.assign(
      new Error(
        current == null
          ? 'هذا المستودع غير مُصنَّف (خام/جاهز) بعد — صنّفه أولاً من إعدادات المستودعات'
          : `هذا المستودع مُصنَّف "${current === 'RAW' ? 'خام' : 'جاهز'}" ولا يطابق مرحلة الخامة المختارة`,
      ),
      { code: 'VALIDATION' },
    );
  }

  if (input.actionType === 'PROCESSING') {
    const prepRow = await client.query<{ is_active: boolean }>(
      `SELECT is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2`,
      [input.preparationTypeId, companyId],
    );
    if (!prepRow.rows.length) throw Object.assign(new Error('نوع التجهيز غير موجود'), { code: 'NOT_FOUND' });
    if (!prepRow.rows[0].is_active) throw Object.assign(new Error('نوع التجهيز غير فعّال'), { code: 'VALIDATION' });
  }

  if (input.actionType !== 'RETURN' && (input.originalSalesInvoiceId || input.externalInvoiceNo)) {
    throw Object.assign(new Error('الفاتورة الأصلية تخص إجراء "مرتجع" فقط'), { code: 'VALIDATION' });
  }
  if (input.originalSalesInvoiceId && input.externalInvoiceNo) {
    throw Object.assign(new Error('اختر فاتورة من البرنامج أو فاتورة خارجية، وليس الاثنين معاً'), { code: 'VALIDATION' });
  }
  if (input.originalSalesInvoiceId) {
    const inv = await client.query<{ customer_id: string }>(
      `SELECT customer_id FROM sales_invoices WHERE id=$1 AND company_id=$2 AND document_status='CONFIRMED'`,
      [input.originalSalesInvoiceId, companyId],
    );
    if (!inv.rows.length) throw Object.assign(new Error('فاتورة البيع غير موجودة أو غير مؤكدة'), { code: 'NOT_FOUND' });
    if (String(inv.rows[0].customer_id) !== String(input.customerId)) {
      throw Object.assign(new Error('العميل لا يطابق فاتورة البيع الأصلية'), { code: 'VALIDATION' });
    }
  }

  if (input.customerId) {
    const custRow = await client.query('SELECT id FROM customers WHERE id=$1 AND company_id=$2', [input.customerId, companyId]);
    if (!custRow.rows.length) throw Object.assign(new Error('العميل غير موجود'), { code: 'NOT_FOUND' });
  }

  assertMovementDateNotFuture(input.movementDate);
  await assertPeriodOpen(client, companyId, input.movementDate ?? todayYmd());

  // فتح العملية ثم إغلاقها دون إدخال أي توب لا يجب أن يستهلك رقماً جديداً: تُعاد تهيئة آخر مسودة فارغة لهذا المستخدم
  // (بلا أتواب ولا نتائج) بدل إنشاء عملية جديدة برقم تالٍ. لا حذف: الصف نفسه يُحدَّث ويحتفظ برقمه.
  if (userId) {
    const stale = await client.query<{ id: string }>(
      `SELECT o.id FROM intake_operations o
        WHERE o.company_id=$1 AND o.created_by_user_id=$2 AND o.status='DRAFT'
          AND o.result_external_job_id IS NULL AND o.result_dispatch_slip_id IS NULL
          AND o.result_return_invoice_id IS NULL AND o.result_sales_invoice_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.intake_operation_id = o.id)
        ORDER BY o.created_at DESC LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [companyId, userId],
    );
    if (stale.rows.length) {
      const reused = await client.query<IntakeOperationRow>(
        `UPDATE intake_operations SET supplier_id=$3, warehouse_id=$4, action_type=$5, customer_id=$6, fabric_stage=$7,
                preparation_type_id=$8, original_sales_invoice_id=$9, external_invoice_no=$10,
                movement_date=COALESCE($11::date, CURRENT_DATE), updated_at=now()
          WHERE id=$1 AND company_id=$2 RETURNING *`,
        [
          stale.rows[0].id, companyId, input.actionType === 'RETURN' ? null : input.supplierId, input.warehouseId, input.actionType,
          input.customerId ?? null, input.fabricStage ?? null, input.preparationTypeId ?? null,
          input.originalSalesInvoiceId ?? null, input.externalInvoiceNo?.trim() || null, input.movementDate ?? null,
        ],
      );
      return reused.rows[0];
    }
  }

  const orderNo = await generateSequentialDocumentNo(client, companyId, 'INTAKE_ORDER');

  const ins = await client.query<IntakeOperationRow>(
    `INSERT INTO intake_operations (
       company_id, order_no, supplier_id, warehouse_id, action_type,
       customer_id, fabric_stage, preparation_type_id, created_by_user_id,
       original_sales_invoice_id, external_invoice_no, movement_date
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12::date, CURRENT_DATE))
     RETURNING *`,
    [
      companyId, orderNo, input.actionType === 'RETURN' ? null : input.supplierId,
      input.warehouseId, input.actionType,
      input.customerId ?? null, input.fabricStage ?? null, input.preparationTypeId ?? null, userId,
      input.originalSalesInvoiceId ?? null, input.externalInvoiceNo?.trim() || null, input.movementDate ?? null,
    ],
  );
  return ins.rows[0];
}

export async function getIntakeOperationById(
  client: PoolClient,
  companyId: string,
  id: string,
): Promise<IntakeOperationRow | null> {
  const res = await client.query<IntakeOperationRow>(
    `SELECT * FROM intake_operations WHERE id=$1 AND company_id=$2`,
    [id, companyId],
  );
  return res.rows[0] ?? null;
}

export interface IntakeOperationListRow {
  id: string; order_no: string; action_type: string; status: string; movement_date: string | null; created_at: string;
  warehouse_name: string | null; party_name: string | null; created_by_name: string | null; rolls_count: number;
  result_return_invoice_id: string | null; result_dispatch_slip_id: string | null; result_sales_invoice_id: string | null; result_external_job_id: string | null;
}

/** عمليات الإدخال: الافتراضي «غير المنتهية» (مسودة وفيها أتواب)، أو الكل (آخر 200). */
export async function listIntakeOperations(client: PoolClient, companyId: string, scope: 'pending' | 'all'): Promise<IntakeOperationListRow[]> {
  const res = await client.query<IntakeOperationListRow>(
    `SELECT o.id, o.order_no, o.action_type, o.status, o.movement_date::text AS movement_date, o.created_at::text AS created_at,
            w.name AS warehouse_name, COALESCE(c.name, s.name) AS party_name, COALESCE(u.full_name, u.username) AS created_by_name,
            (SELECT count(*)::int FROM fabric_rolls r WHERE r.intake_operation_id = o.id AND r.company_id = o.company_id) AS rolls_count,
            o.result_return_invoice_id, o.result_dispatch_slip_id, o.result_sales_invoice_id, o.result_external_job_id
       FROM intake_operations o
       LEFT JOIN warehouses w ON w.id = o.warehouse_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN suppliers s ON s.id = o.supplier_id
       LEFT JOIN users u ON u.id = o.created_by_user_id
      WHERE o.company_id = $1
        AND ($2::text = 'all' OR (o.status = 'DRAFT' AND EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.intake_operation_id = o.id AND r.company_id = o.company_id)))
      ORDER BY o.created_at DESC LIMIT 200`,
    [companyId, scope],
  );
  return res.rows;
}

type FinalizeResult = {
  operation: IntakeOperationRow;
  externalJob?: { id: string; jobNo: string };
  dispatchSlip?: { id: string; slipNo: string };
  returnInvoice?: { id: string; returnNo: string };
  salesInvoice?: { id: string; invoiceNo: string };
};

/**
 * يُنفَّذ بعد حفظ كل الأتواب بشاشة "إنشاء مادة" ضمن سياق هذه العملية
 * (fabric_rolls.intake_operation_id = هذا المعرّف). ينفّذ الإجراء المحدَّد
 * مسبقاً بالشاشة الأولى، ثم يُغلق العملية (status='COMPLETED'). `rawSale`
 * مقبول فقط عند actionType='STOCK' — الأتواب المحدَّدة للبيع فيه تُستثنى من
 * إرسالية المخزون وتُباع بفاتورة واحدة حقيقية لعميل واحد بدلاً من ذلك.
 */
/** يوزّع الأتواب المُدخلة على أسطر فاتورة البيع الأصلية بالخامة نفسها وبحدود الكمية المتاحة للإرجاع (السعر يُورَّث من السطر). */
function allocateRollsToOriginalLines(
  rolls: Array<{ item_id: string; length_m: string; barcode: string }>,
  srcLines: Array<{ id: string; fabric_item_id: string | null; unit: string; available_meters: number; line_no: number }>,
  orderNo: string,
): CreateReturnBody['lines'] {
  const left = new Map(srcLines.map((l) => [l.id, l.available_meters]));
  const out: CreateReturnBody['lines'] = [];
  for (const r of rolls) {
    let need = Math.round((Number(r.length_m) || 0) * 1000) / 1000;
    for (const l of srcLines) {
      if (need <= 0.0005) break;
      if (l.fabric_item_id !== r.item_id || l.unit === 'kg') continue;
      const avail = left.get(l.id) ?? 0;
      if (avail <= 0.0005) continue;
      const take = Math.min(need, avail);
      const yard = l.unit === 'yard';
      const qty = yard ? Math.floor((take / 0.9144) * 1000) / 1000 : Math.floor(take * 1000) / 1000;
      if (qty <= 0) continue;
      left.set(l.id, avail - (yard ? qty * 0.9144 : qty));
      need = Math.round((need - (yard ? qty * 0.9144 : qty)) * 1000) / 1000;
      out.push({
        description: `مرتجع — توب ${r.barcode} (عملية إدخال ${orderNo})`,
        quantity: qty, unitPrice: 0, unit: yard ? 'yard' : 'meter', fabricRollId: null, fabricItemId: r.item_id,
        originalSalesInvoiceLineId: l.id, originalPurchaseInvoiceLineId: null, returnReason: null, notes: null,
      });
    }
    if (need > 0.01) {
      throw Object.assign(
        new Error(`التوب ${r.barcode}: لا توجد في الفاتورة الأصلية كمية مباعة كافية من هذه الخامة (ينقص ${need} م). اختر الفاتورة الصحيحة أو استخدم «فاتورة خارجية».`),
        { code: 'VALIDATION' },
      );
    }
  }
  return out;
}

export async function finalizeIntakeOperation(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  intakeOperationId: string,
  rawSale?: unknown,
  salePricesAllowed = true,
): Promise<FinalizeResult> {
  const opRes = await client.query<IntakeOperationRow>(
    `SELECT * FROM intake_operations WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [intakeOperationId, companyId],
  );
  const op = opRes.rows[0];
  if (!op) throw Object.assign(new Error('عملية الإدخال غير موجودة'), { code: 'NOT_FOUND' });
  if (op.status !== 'DRAFT') {
    throw Object.assign(new Error('تم إنهاء هذه العملية مسبقاً'), { code: 'INVALID_STATE' });
  }

  const rollsRes = await client.query<{
    id: string; item_id: string; length_m: string; barcode: string;
  }>(
    `SELECT id, item_id, length_m, barcode FROM fabric_rolls
     WHERE intake_operation_id=$1 AND company_id=$2 FOR UPDATE`,
    [intakeOperationId, companyId],
  );
  if (!rollsRes.rows.length) {
    throw Object.assign(
      new Error('لا توجد أتواب مُدخَلة بهذه العملية — أدخلي الخامات أولاً من شاشة إنشاء مادة'),
      { code: 'VALIDATION' },
    );
  }
  const rolls = rollsRes.rows;
  const rollIds = rolls.map((r) => r.id);

  const result: FinalizeResult = { operation: op };

  if (op.action_type === 'PROCESSING') {
    const job = await createProcessingExternalJob(client, companyId, userId, {
      supplierId: op.supplier_id,
      fabricStage: op.fabric_stage,
      preparationTypeId: op.preparation_type_id,
      sourceWarehouseId: op.warehouse_id,
      rollIds,
    });
    await client.query(
      `UPDATE intake_operations SET status='COMPLETED', result_external_job_id=$1, updated_at=now() WHERE id=$2`,
      [job.id, intakeOperationId],
    );
    result.externalJob = { id: job.id, jobNo: job.jobNo };
  } else if (op.action_type === 'STOCK' || op.action_type === 'PURCHASE') {
    let soldRollIds = new Set<string>();
    let saleInput: z.infer<typeof finalizeStockSaleSchema> | null = null;
    const hasSalePayload =
      (op.action_type === 'STOCK' || op.action_type === 'PURCHASE')
      && rawSale != null
      && typeof rawSale === 'object'
      && Array.isArray((rawSale as { lines?: unknown }).lines)
      && ((rawSale as { lines: unknown[] }).lines.length > 0);
    if (hasSalePayload) {
      saleInput = finalizeStockSaleSchema.parse(rawSale);
      soldRollIds = new Set(saleInput.lines.map((l) => l.rollId));
      const unknownRollId = saleInput.lines.find((l) => !rolls.some((r) => r.id === l.rollId));
      if (unknownRollId) {
        throw Object.assign(new Error('أحد الأتواب المحدَّدة للبيع لا ينتمي لهذه العملية'), { code: 'VALIDATION' });
      }
    }
    const stockRolls = rolls.filter((r) => !soldRollIds.has(r.id));
    const soldRolls = rolls.filter((r) => soldRollIds.has(r.id));

    if (saleInput && soldRolls.length > 0) {
      // فاتورة بيع مسودة للعميل (بلا اعتماد ولا قيد): تنتقل لمن لديه صلاحية الفوترة والتسعير عبر إشعارات التسعير
      const draft = await createDraftSalesInvoiceForRolls(client, companyId, userId, {
        customerId: saleInput.customerId,
        rolls: saleInput.lines.map((l) => ({ rollId: l.rollId, unitPrice: salePricesAllowed ? l.unitPrice : 0 })),
        notes: `مسودة مُنشأة من عملية إدخال خامة رقم ${op.order_no} — بيع جماعي بانتظار التسعير والاعتماد`,
      });
      result.salesInvoice = { id: draft.id, invoiceNo: draft.invoiceNo };
    }

    let slipId: string | null = null;
    let slipNo: string | null = null;
    if (stockRolls.length > 0) {
      slipNo = await generateSequentialDocumentNo(client, companyId, 'INTAKE_DISPATCH_SLIP');
      const slipIns = await client.query<{ id: string }>(
        `INSERT INTO intake_dispatch_slips (company_id, intake_operation_id, slip_no, slip_type, warehouse_id, supplier_id, created_by_user_id, movement_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE((SELECT movement_date FROM intake_operations WHERE id=$2), CURRENT_DATE))
         RETURNING id`,
        [companyId, intakeOperationId, slipNo, op.action_type, op.warehouse_id, op.supplier_id, userId],
      );
      slipId = slipIns.rows[0].id;
      for (const roll of stockRolls) {
        await client.query(
          `INSERT INTO intake_dispatch_slip_lines (slip_id, fabric_roll_id) VALUES ($1,$2)`,
          [slipId, roll.id],
        );
      }
      result.dispatchSlip = { id: slipId, slipNo };
    }

    await client.query(
      `UPDATE intake_operations
       SET status='COMPLETED', result_dispatch_slip_id=$1, result_sales_invoice_id=$2, updated_at=now()
       WHERE id=$3`,
      [slipId, result.salesInvoice?.id ?? null, intakeOperationId],
    );
  } else {
    // RETURN — فاتورة مرتجع مبيعات حقيقية، مسودة غير مُرحَّلة محاسبياً حتى
    // تُسعَّر وتُؤكَّد لاحقاً (postReturnInvoiceToGl هو ما يخصم فعلياً من ذمة
    // العميل، عبر PATCH /:id/confirm الموجود أصلاً — لا نكرر منطقه هنا).
    let lines: CreateReturnBody['lines'] = rolls.map((r) => ({
      description: `مرتجع — توب ${r.barcode} (عملية إدخال ${op.order_no})`,
      quantity: Number(r.length_m) || 0,
      unitPrice: 0,
      unit: 'meter' as const,
      fabricRollId: null,
      fabricItemId: r.item_id,
      originalSalesInvoiceLineId: null,
      originalPurchaseInvoiceLineId: null,
      returnReason: null,
      notes: null,
    }));
    let originalInvoiceNo = op.external_invoice_no?.trim() || `عملية إدخال خامة ${op.order_no}`;
    let origCurrencyCode: string | null = null;
    let origExchangeRate: number | undefined;
    let origConvertToUsd: boolean | undefined;
    if (op.original_sales_invoice_id) {
      const src = await getSourceSalesInvoiceForReturn(client, companyId, op.original_sales_invoice_id, null);
      if (!src) throw Object.assign(new Error('فاتورة البيع الأصلية غير موجودة أو غير مؤكدة'), { code: 'NOT_FOUND' });
      const hdr = src.header as {
        invoice_no?: string;
        currency_code?: string;
        exchange_rate_to_usd?: string | number;
        usd_converted?: boolean;
      };
      originalInvoiceNo = String(hdr.invoice_no ?? originalInvoiceNo);
      if (hdr.currency_code) origCurrencyCode = String(hdr.currency_code).trim().toUpperCase();
      origConvertToUsd = hdr.usd_converted === false ? false : undefined;
      if (hdr.exchange_rate_to_usd != null && Number(hdr.exchange_rate_to_usd) > 0 && hdr.usd_converted !== false) {
        origExchangeRate = Number(hdr.exchange_rate_to_usd);
      }
      lines = allocateRollsToOriginalLines(rolls, src.lines, op.order_no);
    }

    const branchCurrency = await resolveCompanyDefaultCurrency(client, companyId);
    const currencyCode = origCurrencyCode || branchCurrency;
    const rateInfo = await resolveInvoiceRate(
      client,
      companyId,
      currencyCode,
      origExchangeRate,
      origConvertToUsd,
    );

    const body: CreateReturnBody = {
      returnType: 'SALES_RETURN',
      customerId: op.customer_id,
      supplierId: null,
      originalSalesInvoiceId: op.original_sales_invoice_id,
      originalPurchaseInvoiceId: null,
      originalInvoiceNo,
      returnDate: undefined,
      currencyCode,
      exchangeRateToUsd: rateInfo.rate,
      convertToUsd: rateInfo.usdConverted,
      discountTotal: 0,
      taxTotal: 0,
      notes: `مُنشأة تلقائياً من عملية إدخال خامة رقم ${op.order_no}`,
      reason: null,
      settlementType: 'CREDIT_BALANCE',
      lines,
    };

    // الأتواب أُدخلت فعلاً كأتواب جديدة بالمخزن: لا يُربط البند بتوب الفاتورة الأصلية كي لا يُضاف المخزون مرتين عند تأكيد المرتجع.
    const validated = await validateAndBuildReturnDraft(client, companyId, body, { excludeReturnId: null, stockAlreadyReceived: true });
    const returnNo = `RTN-${op.order_no}`;
    const usdRate = validated.usdConverted ? validated.exchangeRateToUsd : 0;
    const usd = (n: number) => (usdRate > 0 && Number.isFinite(n) ? Math.round((n / usdRate) * 100) / 100 : 0);

    const ins = await client.query<{ id: string; return_no: string }>(
      `INSERT INTO return_invoices (
         company_id, return_no, return_type, customer_id, supplier_id, original_invoice_no,
         original_sales_invoice_id, original_purchase_invoice_id, settlement_type, reason,
         return_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
         status, notes, created_by_user_id, usd_converted
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()::date,$11,$12,$13,$14,$15,$16,$19,$20,$21,$22,'DRAFT',$17,$18,$23)
       RETURNING id, return_no`,
      [
        companyId, returnNo, body.returnType, body.customerId, body.supplierId,
        body.originalInvoiceNo, validated.originalSalesInvoiceId, validated.originalPurchaseInvoiceId,
        validated.settlementType, validated.reason,
        validated.currencyCode, validated.exchangeRateToUsd,
        validated.subtotal, validated.discountTotal, validated.taxTotal, validated.totalAmount,
        body.notes, userId,
        usd(validated.subtotal), usd(validated.discountTotal), usd(validated.taxTotal), usd(validated.totalAmount),
        validated.usdConverted,
      ],
    );
    const returnId = ins.rows[0].id;
    await snapshotReturnSalesRep(client, companyId, returnId);

    for (const ln of validated.lines) {
      await client.query(
        `INSERT INTO return_invoice_lines (
           company_id, return_invoice_id, fabric_roll_id, fabric_item_id,
           description, quantity, unit, unit_price, line_total, unit_price_usd, line_total_usd, notes,
           original_sales_invoice_line_id, original_purchase_invoice_line_id, returned_from_quantity, return_reason
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$15,$16,$10,$11,$12,$13,$14)`,
        [
          companyId, returnId, ln.fabricRollId, ln.fabricItemId,
          ln.description, ln.quantity, ln.unit, ln.unitPrice, ln.lineTotal, ln.notes,
          ln.originalSalesInvoiceLineId, ln.originalPurchaseInvoiceLineId,
          ln.returnedFromQuantity, ln.returnReason, usd(ln.unitPrice), usd(ln.lineTotal),
        ],
      );
    }

    const isPendingPricing =
      validated.totalAmount === 0 &&
      validated.subtotal === 0 &&
      validated.discountTotal === 0 &&
      validated.taxTotal === 0 &&
      validated.lines.every((l) => Number(l.unitPrice || 0) === 0);
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'CUSTOMER',
      partyId: op.customer_id,
      action: 'RETURN_CREATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'return_invoice',
      entityId: returnId,
      referenceType: 'RETURN_INVOICE',
      referenceId: returnId,
      referenceNo: ins.rows[0].return_no,
      status: 'DRAFT',
      amount: isPendingPricing ? null : validated.totalAmount,
      currencyCode: validated.currencyCode,
      description: `إنشاء مسودة مرتجع رقم ${ins.rows[0].return_no}${body.originalInvoiceNo ? ` (فاتورة ${body.originalInvoiceNo})` : ''}${isPendingPricing ? ' — بانتظار التسعير' : ''}`,
      after: {
        returnNo: ins.rows[0].return_no,
        returnType: body.returnType,
        settlementType: validated.settlementType,
        totalAmount: isPendingPricing ? null : validated.totalAmount,
        ...(isPendingPricing ? { pricingStatus: 'PENDING_PRICING' } : {}),
        currencyCode: validated.currencyCode,
      },
      extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
      eventKey: `RT_CR:${returnId}`,
    });

    await client.query(
      `UPDATE intake_operations SET status='COMPLETED', result_return_invoice_id=$1, updated_at=now() WHERE id=$2`,
      [returnId, intakeOperationId],
    );
    result.returnInvoice = { id: returnId, returnNo: ins.rows[0].return_no };
  }

  const updated = await client.query<IntakeOperationRow>(
    `SELECT * FROM intake_operations WHERE id=$1`,
    [intakeOperationId],
  );
  result.operation = updated.rows[0];
  return result;
}
