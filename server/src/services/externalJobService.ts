import { externalLineReferenceSchema, validateExternalReferences, saveExternalReferences } from './externalJobTraceability.js';
import { assertFreshVersion } from './realtimeSync.js';
import {mixedExternalOrigins,registerMixedCost,assertExternalCostUnfrozen} from './mixedExternalCostService.js';
import type { PoolClient } from 'pg';
import { reserveRoll, releaseRollReservation, getRollReservation, consumeRollReservation } from './rollReservationService.js';
import { manufacturingDispatchOrder, linkManufacturingExternal } from './manufacturingCostService.js';
import { z } from 'zod';
import { findOrCreateColor } from './purchaseInvoiceService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { generateSequentialDocumentNo, generateSupplierOrderNo } from '../utils/documentNumbers.js';
import { postExternalJobFeeToGl, reverseExternalJobFeeGl } from './glPostingService.js';
import { verifyCurrentUserPassword } from '../utils/reauthGuard.js';
import { assertNoServiceBilling } from './externalMfgService.js';
import { initializeManufacturing, assertNoLifecycleReturns, assertNoQualityHold, assertLegacyPricing, assertLegacyReceiptAllowed } from './externalManufacturingLifecycle.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

type DbQuery = Pick<PoolClient, 'query'>;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function cleanText(v: unknown): string {
  return String(v ?? '').trim();
}

const lineCreateSchema = externalLineReferenceSchema;

const externalJobCreateSchema = z.object({
  supplierId: z.string().uuid(),
  sentDate: z.string().min(1).optional(),
  notes: z.string().optional().nullable(),
  feeAmount: z.coerce.number().nonnegative().optional().nullable(),
  feeCurrencyCode: z.string().min(1).optional().nullable(),
  lines: z.array(lineCreateSchema).min(1),
});

const receiveLineSchema = z.object({
  newColorName: z.string().optional().nullable(),
  newColorCode: z.string().optional().nullable(),
  newBarcode: z.string().optional().nullable(),
  newLengthM: z.coerce.number().nonnegative().optional().nullable(),
  receiptNotes: z.string().optional().nullable(),
});

async function assertSupplier(client: PoolClient, companyId: string, supplierId: string): Promise<void> {
  const r = await client.query(`SELECT id FROM suppliers WHERE id=$1 AND company_id=$2`, [supplierId, companyId]);
  if (!r.rows.length) throw Object.assign(new Error('المورد غير موجود'), { code: 'NOT_FOUND' });
}

/**
 * ينقل توباً واحداً إلى حالة "مهمة خارجية" ويكتب حركة المخزون المقابلة —
 * نفس الشكل المستخدَم بالضبط بـconfirmExternalJob، مُستخرَج كدالة واحدة
 * ليُستدعى أيضاً من إنشاء مهمة "مصنعية" (CONFIRMED مباشرة) دون تكرار الاستعلامات.
 */
async function sendRollToExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rollId: string,
  jobId: string,
  jobNo: string,
): Promise<void> {
  const before = await client.query('SELECT status FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE', [rollId, companyId]);
  const previousStatus = before.rows[0]?.status;
  if (!previousStatus) throw Object.assign(new Error('الثوب غير موجود'), { code: 'NOT_FOUND' });
  await client.query(
    `UPDATE fabric_rolls SET status='AT_EXTERNAL_JOB', updated_at=now() WHERE id=$1 AND company_id=$2`,
    [rollId, companyId],
  );
  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type, old_status, new_status,
       reference_type, reference_id, reference_no, notes, created_by_user_id
     ) VALUES ($1,$2,'EXTERNAL_JOB_SENT',$8,'AT_EXTERNAL_JOB',$3,$4,$5,$6,$7)`,
    [companyId, rollId, 'EXTERNAL_JOB', jobId, jobNo, `إرسال لمهمة خارجية ${jobNo}`, userId, previousStatus],
  );
}

async function insertAuditLog(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  action: string,
  entityId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, 'external_job', $4, $5::jsonb)`,
    [companyId, userId, action, entityId, JSON.stringify(details)],
  );
}

export async function createExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  raw: unknown,
): Promise<{ id: string; jobNo: string }> {
  const input = externalJobCreateSchema.parse(raw);
  const refs = await validateExternalReferences(client, companyId, input.lines.map(l => l.rollId), input.lines);
  await assertSupplier(client, companyId, input.supplierId);

  // Validate each roll belongs to this company and is currently available —
  // final enforcement happens again at confirm() since time may pass between
  // creating the draft and sending it.
  for (const ln of input.lines) {
    const r = await client.query<{ status: string; entry_basis: string }>(
      `SELECT status, entry_basis FROM fabric_rolls WHERE id=$1 AND company_id=$2`,
      [ln.rollId, companyId],
    );
    if (!r.rows.length) {
      throw Object.assign(new Error('الثوب غير موجود'), { code: 'NOT_FOUND' });
    }
    // المصنعية الخارجية تعمل بالأمتار (إرسال/استلام/هدر)؛ توب الوزن كميته كيلوغرامات فلا يدخلها كي لا تُنتج أرقام أمتار مضللة
    if (r.rows[0].entry_basis === 'WEIGHT') {
      throw Object.assign(new Error('هذا التوب مُدخل بالوزن (كيلو) وهذا المسار العام للإرسالية بالأمتار فقط — استخدم «إرسال للمصنعية» لأتواب الوزن'), { code: 'VALIDATION' });
    }
    if (r.rows[0].status !== 'AVAILABLE') {
      throw Object.assign(new Error('أحد الأتواب المختارة غير متاح حالياً'), { code: 'INVALID_STOCK' });
    }
  }

  const jobNo = await generateSequentialDocumentNo(client, companyId, 'EXTERNAL_JOB');

  let feeExchangeRateToUsd: number | null = null;
  const feeCurrencyCode = input.feeCurrencyCode ? input.feeCurrencyCode.trim().toUpperCase() : null;
  if (input.feeAmount != null && feeCurrencyCode) {
    feeExchangeRateToUsd = feeCurrencyCode === 'USD' ? 1 : await getExchangeRateToUsdTx(client, companyId, feeCurrencyCode);
    if (!feeExchangeRateToUsd || feeExchangeRateToUsd <= 0) {
      throw Object.assign(new Error('سعر صرف غير صالح لعملة الأجرة'), { code: 'VALIDATION' });
    }
  }

  const ins = await client.query<{ id: string }>(
    `INSERT INTO external_jobs (
       company_id, job_no, supplier_id, sent_date, notes,
       fee_amount, fee_currency_code, fee_exchange_rate_to_usd, created_by_user_id
     ) VALUES ($1,$2,$3,COALESCE($4::date, current_date),$5,$6,$7,$8,$9)
     RETURNING id`,
    [
      companyId,
      jobNo,
      input.supplierId,
      input.sentDate ?? null,
      cleanText(input.notes) || null,
      input.feeAmount ?? null,
      feeCurrencyCode,
      feeExchangeRateToUsd,
      userId,
    ],
  );
  const jobId = ins.rows[0].id;

  for (const ln of input.lines) {
    await client.query(
      `INSERT INTO external_job_lines
         (job_id, company_id, roll_id, sent_item_id, sent_color_id, sent_length_m, sent_weight_kg, sent_barcode, sent_lot_no, sent_design_code, sent_color_code)
       SELECT $1, $2, fr.id, fr.item_id, fr.color_id, fr.length_m,
              COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg),
              fr.barcode,
              NULLIF(btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)), ''),
              COALESCE(NULLIF(btrim(fi.design_no), ''), NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), '')),
              NULLIF(btrim(fc.color_code), '')
         FROM fabric_rolls fr
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id
         LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.id = $3 AND fr.company_id = $2`,
      [jobId, companyId, ln.rollId],
    );
  }
  // قرار بشير: المسودة تحجز أتواباً دون إخراجها من المخزون؛ يُحرَّر الحجز عند التأكيد أو الإلغاء
  for (const ln of input.lines) await reserveRoll(client, companyId, userId, ln.rollId, { type: 'EXTERNAL_JOB_DRAFT', id: jobId, number: jobNo });

  await saveExternalReferences(client, companyId, jobId, refs);
  return { id: jobId, jobNo };
}

export async function listExternalJobs(
  db: DbQuery,
  companyId: string,
  opts: { search?: string; supplierId?: string; documentStatus?: string; dateFrom?: string; dateTo?: string; jobKind?: string; lifecycle?: string; page?: number; pageSize?: number },
): Promise<{ rows: unknown[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const conds: string[] = ['ej.company_id = $1'];
  const params: unknown[] = [companyId];
  let p = 2;

  if (opts.search?.trim()) {
    conds.push(`(ej.job_no ILIKE $${p} OR s.name ILIKE $${p})`);
    params.push(`%${opts.search.trim()}%`);
    p++;
  }
  if (opts.supplierId) {
    conds.push(`ej.supplier_id = $${p}::uuid`);
    params.push(opts.supplierId);
    p++;
  }
  if (opts.documentStatus === 'ALL') {
    /* no filter */
  } else if (opts.documentStatus && ['DRAFT', 'CONFIRMED', 'VOIDED'].includes(opts.documentStatus)) {
    conds.push(`ej.document_status = $${p}`);
    params.push(opts.documentStatus);
    p++;
  } else {
    conds.push(`ej.document_status <> 'VOIDED'`);
  }
  if (opts.dateFrom) {
    conds.push(`ej.sent_date >= $${p}::date`);
    params.push(opts.dateFrom);
    p++;
  }
  if (opts.dateTo) {
    conds.push(`ej.sent_date <= $${p}::date`);
    params.push(opts.dateTo);
    p++;
  }
  // السارية (لم تُقفل دورتها) للاستلام، والمقفلة تبقى في الأرشيف للعرض.
  if (opts.lifecycle === 'OPEN') conds.push("ej.lifecycle_closed_at IS NULL AND ej.job_kind <> 'LEGACY_RECEIPT'");
  else if (opts.lifecycle === 'CLOSED') conds.push('ej.lifecycle_closed_at IS NOT NULL');
  if (opts.jobKind && ['GENERAL', 'PROCESSING'].includes(opts.jobKind)) {
    conds.push(`ej.job_kind = $${p}`);
    params.push(opts.jobKind);
    p++;
  }

  const where = conds.join(' AND ');
  const [rows, countRow] = await Promise.all([
    db.query(
      `SELECT ej.*, s.name AS supplier_name,
              pt.name AS preparation_type_name, w.name AS source_warehouse_name,
              (SELECT COUNT(*)::int FROM external_job_lines l WHERE l.job_id = ej.id) AS line_count,
              (SELECT COUNT(*)::int FROM external_job_lines l WHERE l.job_id = ej.id AND l.line_status = 'RECEIVED') AS received_count,
              COALESCE((SELECT SUM(l.sent_length_m) FROM external_job_lines l WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status<>'CANCELLED'),0) AS sent_m,
              CASE WHEN EXISTS(SELECT 1 FROM external_job_return_batches b WHERE b.job_id=ej.id AND b.company_id=ej.company_id)
                THEN COALESCE((SELECT SUM(r.length_m) FROM external_job_return_lines r WHERE r.job_id=ej.id AND r.company_id=ej.company_id),0)
                WHEN EXISTS(SELECT 1 FROM external_job_receipts r WHERE r.job_id=ej.id AND r.company_id=ej.company_id)
                THEN (SELECT returned_length_m FROM external_job_receipts r WHERE r.job_id=ej.id AND r.company_id=ej.company_id)
                ELSE COALESCE((SELECT SUM(COALESCE(l.new_length_m,l.sent_length_m)) FROM external_job_lines l WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status='RECEIVED'),0) END AS returned_m,
              COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.job_id=ej.id AND s.company_id=ej.company_id AND s.kind='SHORTAGE'),0)
                +COALESCE((SELECT shortage_approved_length_m FROM external_job_receipts r WHERE r.job_id=ej.id AND r.company_id=ej.company_id),0) AS shortage_m,
              COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.job_id=ej.id AND s.company_id=ej.company_id AND s.kind='EXCESS'),0) AS excess_m,
              EXISTS(SELECT 1 FROM external_job_return_lines r WHERE r.job_id=ej.id AND r.company_id=ej.company_id AND r.defective AND r.resolution IS NULL) AS open_defects,
              (ej.qty_unit = 'KG' OR (
                EXISTS(SELECT 1 FROM external_job_lines l WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status<>'CANCELLED')
                AND NOT EXISTS(
                  SELECT 1 FROM external_job_lines l
                    JOIN fabric_rolls fr ON fr.id=l.roll_id AND fr.company_id=l.company_id
                   WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status<>'CANCELLED'
                     AND COALESCE(fr.entry_basis, 'LENGTH') <> 'WEIGHT'
                )
              )) AS is_kg_job,
              (SELECT SUM(bl.total)
                 FROM external_service_billing_lines bl
                 JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
                WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                  AND bl.status = 'INVOICED' AND esi.status = 'POSTED') AS billed_fee_amount,
              (SELECT esi.currency_code
                 FROM external_service_billing_lines bl
                 JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
                WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                  AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
                ORDER BY esi.created_at DESC LIMIT 1) AS billed_fee_currency_code,
              (SELECT esi.created_at
                 FROM external_service_billing_lines bl
                 JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
                WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                  AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
                ORDER BY esi.created_at DESC LIMIT 1) AS billed_fee_posted_at,
              (SELECT esi.invoice_no
                 FROM external_service_billing_lines bl
                 JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
                WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                  AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
                ORDER BY esi.created_at DESC LIMIT 1) AS billed_invoice_no
       FROM external_jobs ej
       INNER JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id
       LEFT JOIN external_job_preparation_types pt ON pt.id = ej.preparation_type_id AND pt.company_id = ej.company_id
       LEFT JOIN warehouses w ON w.id = ej.source_warehouse_id AND w.company_id = ej.company_id
       WHERE ${where}
       ORDER BY ej.sent_date DESC, ej.created_at DESC
       LIMIT $${p} OFFSET $${p + 1}`,
      [...params, pageSize, offset],
    ),
    db.query(
      `SELECT COUNT(*)::int AS total
       FROM external_jobs ej
       INNER JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id
       WHERE ${where}`,
      params,
    ),
  ]);

  return { rows: rows.rows, total: countRow.rows[0].total, page, pageSize };
}

const LINE_SELECT = `
  l.id, l.job_id, l.roll_id, l.line_status, l.customer_order_id, l.customer_order_line_id,
  l.sent_color_id, l.sent_length_m, l.sent_barcode, l.sent_weight_kg, l.sent_lot_no,
  l.sent_design_code, l.sent_color_code,
  l.received_at, l.received_by_user_id,
  l.new_color_id, l.new_barcode, l.new_length_m, l.receipt_notes,
  COALESCE(NULLIF(l.sent_lot_no, ''), NULLIF(fr.lot_no, '')) AS roll_lot_no,
  fr.barcode AS current_barcode, fr.status AS roll_status, fr.length_m AS current_length_m,
  fr.width_cm AS roll_width_cm, fr.gsm AS roll_gsm, fr.entry_basis,
  COALESCE(l.sent_weight_kg, fr.actual_weight_kg, fr.calculated_weight_kg) AS roll_weight_kg,
  fi.name AS item_name, fi.internal_code AS item_internal_code,
  COALESCE(NULLIF(l.sent_design_code, ''), fi.supplier_code) AS item_supplier_code,
  fc.name_ar AS current_color_name_ar, fc.color_code AS current_color_code,
  nc.name_ar AS new_color_name_ar, nc.color_code AS new_color_code,
  sc.name_ar AS sent_color_name_ar, COALESCE(NULLIF(l.sent_color_code, ''), sc.color_code) AS sent_color_code
`;

export async function getExternalJobById(
  db: DbQuery,
  companyId: string,
  id: string,
): Promise<{ header: Record<string, unknown>; lines: Record<string, unknown>[] } | null> {
  const h = await db.query(
    `SELECT ej.*, s.name AS supplier_name, s.phone AS supplier_phone,
            pt.name AS preparation_type_name, pt.default_waste_pct AS preparation_type_default_waste_pct,
            CASE WHEN ej.document_status='DRAFT' THEN (
              SELECT jsonb_agg(jsonb_build_object('name', COALESCE(p.name, t.x->>'name'), 'quantity', (t.x->>'quantity')::numeric, 'basis', t.x->>'basis') ORDER BY t.ord)
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ej.draft_payload->'services')='array' THEN ej.draft_payload->'services' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(x, ord)
                LEFT JOIN external_job_preparation_types p ON p.id::text = t.x->>'serviceId' AND p.company_id=ej.company_id) END AS draft_services,
            w.name AS source_warehouse_name,
            (ej.qty_unit = 'KG' OR (
              EXISTS(SELECT 1 FROM external_job_lines l WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status<>'CANCELLED')
              AND NOT EXISTS(
                SELECT 1 FROM external_job_lines l
                  JOIN fabric_rolls fr ON fr.id=l.roll_id AND fr.company_id=l.company_id
                 WHERE l.job_id=ej.id AND l.company_id=ej.company_id AND l.line_status<>'CANCELLED'
                   AND COALESCE(fr.entry_basis, 'LENGTH') <> 'WEIGHT'
              )
            )) AS is_kg_job,
            (SELECT SUM(bl.total)
               FROM external_service_billing_lines bl
               JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
              WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                AND bl.status = 'INVOICED' AND esi.status = 'POSTED') AS billed_fee_amount,
            (SELECT esi.currency_code
               FROM external_service_billing_lines bl
               JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
              WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
              ORDER BY esi.created_at DESC LIMIT 1) AS billed_fee_currency_code,
            (SELECT esi.created_at
               FROM external_service_billing_lines bl
               JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
              WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
              ORDER BY esi.created_at DESC LIMIT 1) AS billed_fee_posted_at,
            (SELECT esi.invoice_no
               FROM external_service_billing_lines bl
               JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
              WHERE bl.job_id = ej.id AND bl.company_id = ej.company_id
                AND bl.status = 'INVOICED' AND esi.status = 'POSTED'
              ORDER BY esi.created_at DESC LIMIT 1) AS billed_invoice_no
     FROM external_jobs ej
     INNER JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id
     LEFT JOIN external_job_preparation_types pt ON pt.id = ej.preparation_type_id AND pt.company_id = ej.company_id
     LEFT JOIN warehouses w ON w.id = ej.source_warehouse_id AND w.company_id = ej.company_id
     WHERE ej.id=$1 AND ej.company_id=$2`,
    [id, companyId],
  );
  if (!h.rows.length) return null;

  const lines = await db.query(
    `SELECT ${LINE_SELECT}
     FROM external_job_lines l
     LEFT JOIN fabric_rolls fr ON fr.id = l.roll_id AND fr.company_id = l.company_id
     LEFT JOIN fabric_items fi ON fi.id = fr.item_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     LEFT JOIN fabric_colors nc ON nc.id = l.new_color_id
     LEFT JOIN fabric_colors sc ON sc.id = l.sent_color_id
     WHERE l.job_id=$1 AND l.company_id=$2
     ORDER BY l.created_at`,
    [id, companyId],
  );

  return { header: h.rows[0] as Record<string, unknown>, lines: lines.rows as Record<string, unknown>[] };
}

export async function confirmExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  jobId: string,
): Promise<void> {
  const jobRow = await client.query(
    `SELECT * FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (jobRow.rows[0]) await assertFreshVersion(client, 'external_jobs', companyId, jobId, jobRow.rows[0].row_version);
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  const job = jobRow.rows[0];
  if (job.document_status !== 'DRAFT') {
    throw Object.assign(new Error('المهمة مؤكدة أو ملغاة مسبقاً'), { code: 'INVALID_STATE' });
  }

  const lines = await client.query(
    `SELECT l.id, l.roll_id, l.customer_order_id, l.customer_order_line_id, fr.barcode, fr.status, fr.color_id, fr.length_m
     FROM external_job_lines l
     INNER JOIN fabric_rolls fr ON fr.id = l.roll_id AND fr.company_id = l.company_id
     WHERE l.job_id=$1 AND l.company_id=$2
     FOR UPDATE OF fr`,
    [jobId, companyId],
  );

  await validateExternalReferences(client, companyId, lines.rows.map(l => l.roll_id), lines.rows.map(l => ({rollId:l.roll_id,customerOrderId:l.customer_order_id,customerOrderLineId:l.customer_order_line_id})));

  // حجز المسودة نفسها يُحرَّر قبل الإرسال (الحجز لا يخرج الثوب من المخزون)؛ حجز لمرجع آخر يمنع الإرسال كما كان
  for (const ln of lines.rows) {
    const own = await getRollReservation(client, companyId, ln.roll_id);
    if (own && own.reference_type === 'EXTERNAL_JOB_DRAFT' && own.reference_id === jobId) {
      await consumeRollReservation(client, companyId, userId, ln.roll_id);
      if (ln.status === 'RESERVED') {
        await client.query("UPDATE fabric_rolls SET status='AVAILABLE',updated_at=now() WHERE company_id=$1 AND id=$2", [companyId, ln.roll_id]);
        ln.status = 'AVAILABLE';
      }
    }
  }
  for (const ln of lines.rows) {
    if (ln.status !== 'AVAILABLE') {
      throw Object.assign(
        new Error(`الثوب ${ln.barcode} غير متاح حالياً (الحالة: ${ln.status}) — لا يمكن إرساله.`),
        { code: 'INVALID_STOCK' },
      );
    }
  }

  // مسودة مصنعية (PROCESSING): بقية الخطوات تُنفَّذ عند التأكيد بنفس حمولة الإنشاء
  const rollIdsAll = lines.rows.map((l) => l.roll_id as string);
  const isProc = job.job_kind === 'PROCESSING';
  const procMixed = isProc && job.traceability_only ? await mixedExternalOrigins(client, companyId, rollIdsAll) : [];
  const procOrder = isProc && !job.traceability_only ? await manufacturingDispatchOrder(client, companyId, rollIdsAll) : null;
  for (const ln of lines.rows) {
    await client.query(
      `UPDATE external_job_lines ejl
       SET sent_item_id     = COALESCE(ejl.sent_item_id, fr.item_id),
           sent_color_id    = $3,
           sent_length_m    = $4,
           sent_barcode     = $5,
           sent_weight_kg   = COALESCE(ejl.sent_weight_kg, fr.actual_weight_kg, fr.calculated_weight_kg),
           sent_lot_no      = COALESCE(ejl.sent_lot_no, NULLIF(btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)), '')),
           sent_design_code = COALESCE(ejl.sent_design_code, COALESCE(NULLIF(btrim(fi.design_no), ''), NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), ''))),
           sent_color_code  = COALESCE(ejl.sent_color_code, NULLIF(btrim(fc.color_code), ''))
       FROM fabric_rolls fr
       LEFT JOIN fabric_items fi ON fi.id = fr.item_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
       WHERE ejl.id = $1 AND ejl.company_id = $2 AND fr.id = ejl.roll_id`,
      [ln.id, companyId, ln.color_id, ln.length_m, ln.barcode],
    );
    await sendRollToExternalJob(client, companyId, userId, ln.roll_id, jobId, String(job.job_no));
  }

  await client.query(
    `UPDATE external_jobs SET document_status='CONFIRMED', ${isProc ? 'sent_date=current_date, ' : ''}updated_at=now() WHERE id=$1 AND company_id=$2`,
    [jobId, companyId],
  );
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(job.supplier_id),
    action: 'EXTERNAL_JOB_CONFIRMED',
    categoryGroup: 'ADMIN',
    entityType: 'external_job',
    entityId: jobId,
    referenceType: 'EXTERNAL_JOB',
    referenceId: jobId,
    referenceNo: String(job.job_no),
    status: 'CONFIRMED',
    description: `اعتماد مهمة مصنعية رقم ${job.job_no} (${rollIdsAll.length} ثوب)`,
    before: { documentStatus: 'DRAFT' },
    after: { documentStatus: 'CONFIRMED', rolls: rollIdsAll.length },
    eventKey: `EJ_CF:${jobId}`,
  });
  if (isProc) {
    if (job.traceability_only) await registerMixedCost(client, companyId, jobId, procMixed);
    await initializeManufacturing(client, companyId, jobId, job.draft_payload ?? {});
    if (procOrder) await linkManufacturingExternal(client, companyId, userId!, procOrder, jobId);
    await insertAuditLog(client, companyId, userId, 'EXTERNAL_JOB_DRAFT_CONFIRMED', jobId, { rolls: rollIdsAll.length });
  }
}

export async function receiveExternalJobLine(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  lineId: string,
  raw: unknown,
): Promise<void> {
  const input = receiveLineSchema.parse(raw);

  const lineRow = await client.query(
    `SELECT l.*, ej.document_status AS job_status, ej.job_no
     FROM external_job_lines l
     INNER JOIN external_jobs ej ON ej.id = l.job_id AND ej.company_id = l.company_id
     WHERE l.id=$1 AND l.company_id=$2 FOR UPDATE OF l, ej`,
    [lineId, companyId],
  );
  if (!lineRow.rows.length) throw Object.assign(new Error('سطر المهمة غير موجود'), { code: 'NOT_FOUND' });
  const line = lineRow.rows[0];
  await assertLegacyReceiptAllowed(client, companyId, line.job_id);
  if (line.job_status !== 'CONFIRMED') {
    throw Object.assign(new Error('المهمة ليست مؤكدة بعد'), { code: 'INVALID_STATE' });
  }
  if (line.line_status !== 'SENT') {
    throw Object.assign(new Error('تم استلام هذا السطر مسبقاً'), { code: 'INVALID_STATE' });
  }

  const rollRow = await client.query(
    `SELECT id, item_id, barcode, status, length_m FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [line.roll_id, companyId],
  );
  if (!rollRow.rows.length) throw Object.assign(new Error('الثوب غير موجود'), { code: 'NOT_FOUND' });
  const roll = rollRow.rows[0];
  if (roll.status !== 'AT_EXTERNAL_JOB') {
    throw Object.assign(new Error('الثوب ليس بحالة "مهمة خارجية" حالياً'), { code: 'INVALID_STATE' });
  }

  const newColorId = await findOrCreateColor(
    client,
    companyId,
    cleanText(input.newColorName),
    cleanText(input.newColorCode),
    roll.item_id,
  );

  let newBarcode: string | null = null;
  const requestedBarcode = cleanText(input.newBarcode);
  if (requestedBarcode && requestedBarcode !== roll.barcode) {
    const dup = await client.query(
      `SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode=$2 AND id<>$3`,
      [companyId, requestedBarcode, roll.id],
    );
    if (dup.rows.length) {
      throw Object.assign(new Error('هذا الباركود مستخدم بثوب آخر'), { code: 'VALIDATION' });
    }
    newBarcode = requestedBarcode;
  }

  const newLengthM = input.newLengthM != null ? input.newLengthM : null;

  await client.query(
    `UPDATE fabric_rolls
     SET color_id = COALESCE($3, color_id),
         barcode = COALESCE($4, barcode),
         length_m = COALESCE($5, length_m),
         status = 'AVAILABLE',
         updated_at = now()
     WHERE id=$1 AND company_id=$2`,
    [roll.id, companyId, newColorId, newBarcode, newLengthM],
  );

  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type, old_status, new_status,
       length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id
     ) VALUES ($1,$2,'EXTERNAL_JOB_RETURNED','AT_EXTERNAL_JOB','AVAILABLE',$3,$4,$5,$6,$7,$8)`,
    [
      companyId,
      roll.id,
      newLengthM != null ? round2(newLengthM - Number(roll.length_m || 0)) : null,
      'EXTERNAL_JOB',
      line.job_id,
      String(line.job_no),
      `استلام من مهمة خارجية ${line.job_no}`,
      userId,
    ],
  );

  await client.query(
    `UPDATE external_job_lines
     SET line_status='RECEIVED', received_at=now(), received_by_user_id=$3,
         new_color_id=$4, new_barcode=$5, new_length_m=$6, receipt_notes=$7
     WHERE id=$1 AND company_id=$2`,
    [lineId, companyId, userId, newColorId, newBarcode, newLengthM, cleanText(input.receiptNotes) || null],
  );
}

export async function setExternalJobFee(
  client: PoolClient,
  companyId: string,
  jobId: string,
  raw: unknown,
): Promise<void> {
  await assertLegacyPricing(client, companyId, jobId);
  const schema = z.object({
    feeAmount: z.coerce.number().nonnegative(),
    feeCurrencyCode: z.string().min(1),
  });
  const input = schema.parse(raw);

  const jobRow = await client.query(
    `SELECT fee_posted_at FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  if (jobRow.rows[0].fee_posted_at) {
    throw Object.assign(new Error('تم ترحيل الأجرة محاسبياً — لا يمكن تعديلها الآن'), { code: 'INVALID_STATE' });
  }

  await assertExternalCostUnfrozen(client,companyId,jobId);
  const currencyCode = input.feeCurrencyCode.trim().toUpperCase();
  const exchangeRateToUsd = currencyCode === 'USD' ? 1 : await getExchangeRateToUsdTx(client, companyId, currencyCode);
  if (!exchangeRateToUsd || exchangeRateToUsd <= 0) {
    throw Object.assign(new Error('سعر صرف غير صالح لعملة الأجرة'), { code: 'VALIDATION' });
  }

  await client.query(
    `UPDATE external_jobs
     SET fee_amount=$3, fee_currency_code=$4, fee_exchange_rate_to_usd=$5, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [jobId, companyId, input.feeAmount, currencyCode, exchangeRateToUsd],
  );
}

/**
 * تسعير مهمة "مصنعية" بالكيلو أو بالمتر — الإجمالي (fee_amount) يُحسَب هنا
 * من الكمية المعتمدة للحساب × سعر الوحدة (لا من كمية الأتواب المرسلة
 * فعلياً، التي تبقى بسطور المهمة دون أي تغيير). ترحيل الأجرة محاسبياً
 * (postExternalJobFee) يستمر يقرأ fee_amount كما هو بلا أي تعديل.
 */
export async function setExternalJobProcessingPricing(
  client: PoolClient,
  companyId: string,
  jobId: string,
  raw: unknown,
): Promise<void> {
  await assertLegacyPricing(client, companyId, jobId);
  const schema = z.object({
    pricingMethod: z.enum(['BY_KG', 'BY_METER']),
    approvedQuantity: z.coerce.number().nonnegative(),
    unitPrice: z.coerce.number().nonnegative(),
    feeCurrencyCode: z.string().min(1),
  });
  const input = schema.parse(raw);

  const jobRow = await client.query(
    `SELECT job_kind, fee_posted_at FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  if (jobRow.rows[0].job_kind !== 'PROCESSING') {
    throw Object.assign(new Error('التسعير بالكمية متاح فقط لمهام المصنعية'), { code: 'VALIDATION' });
  }
  if (jobRow.rows[0].fee_posted_at) {
    throw Object.assign(new Error('تم ترحيل الأجرة محاسبياً — لا يمكن تعديلها الآن'), { code: 'INVALID_STATE' });
  }

  await assertExternalCostUnfrozen(client,companyId,jobId);
  const currencyCode = input.feeCurrencyCode.trim().toUpperCase();
  const exchangeRateToUsd = currencyCode === 'USD' ? 1 : await getExchangeRateToUsdTx(client, companyId, currencyCode);
  if (!exchangeRateToUsd || exchangeRateToUsd <= 0) {
    throw Object.assign(new Error('سعر صرف غير صالح لعملة الأجرة'), { code: 'VALIDATION' });
  }

  const feeAmount = round2(input.approvedQuantity * input.unitPrice);

  await client.query(
    `UPDATE external_jobs
     SET pricing_method=$3, approved_quantity=$4, unit_price=$5,
         fee_amount=$6, fee_currency_code=$7, fee_exchange_rate_to_usd=$8, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [jobId, companyId, input.pricingMethod, input.approvedQuantity, input.unitPrice, feeAmount, currencyCode, exchangeRateToUsd],
  );
}

export async function postExternalJobFee(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  jobId: string,
): Promise<void> {
  const jobRow = await client.query(
    `SELECT * FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (jobRow.rows[0]) await assertFreshVersion(client, 'external_jobs', companyId, jobId, jobRow.rows[0].row_version);
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  const job = jobRow.rows[0];
  if (job.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('يجب تأكيد المهمة أولاً'), { code: 'INVALID_STATE' });
  }
  if (job.fee_amount == null || job.fee_currency_code == null) {
    throw Object.assign(new Error('أدخل الأجرة وعملتها أولاً'), { code: 'VALIDATION' });
  }
  if (job.fee_posted_at) {
    throw Object.assign(new Error('تم ترحيل الأجرة مسبقاً'), { code: 'INVALID_STATE' });
  }
  await assertNoServiceBilling(client, companyId, jobId);

  // أجرة بعملة غير الدولار: تُرحَّل بعملتها دون تحويل (التحويل للدولار يبقى لتكلفة التصنيع الداخلية فقط).
  const feeCcy = String(job.fee_currency_code).trim().toUpperCase();
  const ownCurrency = feeCcy !== 'USD';
  const feeAmountUsd = ownCurrency ? round2(Number(job.fee_amount)) : round2(Number(job.fee_amount) / Number(job.fee_exchange_rate_to_usd || 1));

  // N-0251 (P0-08 / QA08-07): إذا كانت هناك أتواب ناتجة مستلمة، تُرسمل الأجرة تناسبياً على تكلفتها وحساب 1130 (INVENTORY)
  // وتُسجَّل بفاتورة خدمات مرتبطة في «مركز فواتير الخدمات» لمنع ازدواج الرسملة وإخفاء قرار التسعير المعلّق.
  const outRolls = (await client.query<{ id: string; length_m: string; unit_cost: string | null; status: string }>(
    `SELECT fr.id, fr.length_m::text AS length_m, fr.unit_cost::text AS unit_cost, fr.status
       FROM fabric_rolls fr
      WHERE fr.company_id = $1
        AND fr.id IN (
          SELECT rl.result_roll_id
            FROM external_job_return_lines rl
           WHERE rl.company_id = $1 AND rl.job_id = $2
        )
      ORDER BY fr.id FOR UPDATE`,
    [companyId, jobId],
  )).rows;

  const capRolls = outRolls.filter((r) => ['AVAILABLE', 'RESERVED', 'DAMAGED', 'AT_EXTERNAL_JOB'].includes(r.status) && Number(r.length_m) > 0);
  const totalLen = capRolls.reduce((s, r) => s + Number(r.length_m), 0);
  let inventoryAmount = 0;

  if (capRolls.length > 0 && totalLen > 0 && feeAmountUsd > 0) {
    let remaining = feeAmountUsd;
    for (let i = 0; i < capRolls.length; i += 1) {
      const r = capRolls[i];
      const len = Number(r.length_m);
      const share = i === capRolls.length - 1 ? remaining : round2((feeAmountUsd * len) / totalLen);
      remaining = round2(remaining - share);
      const delta = share / len;
      const before = r.unit_cost == null ? 0 : Number(r.unit_cost);
      const after = Math.round((before + delta) * 10000) / 10000;
      await client.query(
        // توب بلا سعر خامة: الأجرة وحدها ليست تكلفته، فتُعلَّم ناقصة حتى يوضع السعر (C-046)
        `UPDATE fabric_rolls SET unit_cost=$3, updated_at=now(),
                general_cost_item_id=CASE WHEN COALESCE(unit_cost,0)=0 THEN item_id ELSE general_cost_item_id END,
                general_cost_base=CASE WHEN COALESCE(unit_cost,0)=0 THEN 0 ELSE general_cost_base END,
                general_cost_at=CASE WHEN COALESCE(unit_cost,0)=0 THEN now() ELSE general_cost_at END WHERE id=$1 AND company_id=$2`,
        [r.id, companyId, after],
      );
      inventoryAmount = round2(inventoryAmount + share);
    }
  }

  await postExternalJobFeeToGl(client, {
    companyId,
    jobId,
    jobNo: String(job.job_no),
    feeDate: String(job.sent_date),
    supplierId: String(job.supplier_id),
    feeAmountUsd,
    ledgerCurrency: ownCurrency ? feeCcy : undefined,
    inventoryAmount,
    userId,
  });

  if (outRolls.length > 0 && feeAmountUsd > 0) {
    const supInvNo = String(job.job_no);
    const existingInv = await client.query<{ id: string }>(
      `SELECT id FROM external_service_invoices
        WHERE company_id=$1 AND supplier_id=$2 AND supplier_invoice_no=$3 AND currency_code=$4 AND status <> 'VOIDED'
        LIMIT 1`,
      [companyId, String(job.supplier_id), supInvNo, feeCcy],
    );
    let serviceInvId: string | null = existingInv.rows[0]?.id ?? null;
    if (!serviceInvId) {
      const invNo = await generateSequentialDocumentNo(client, companyId, 'EXTERNAL_SERVICE_INVOICE');
      const invIns = await client.query<{ id: string }>(
        `INSERT INTO external_service_invoices
           (company_id, invoice_no, supplier_id, supplier_invoice_no, supplier_invoice_date, currency_code, subtotal, total, notes, created_by, supplemental_for_job_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10)
         RETURNING id`,
        [companyId, invNo, String(job.supplier_id), supInvNo, String(job.sent_date).slice(0, 10), feeCcy, feeAmountUsd, `ترحيل أجرة مهمة مصنعية ${job.job_no}`, userId, jobId],
      );
      serviceInvId = invIns.rows[0]?.id ?? null;
    }
    if (serviceInvId) {
      const updBilling = await client.query(
        `UPDATE external_service_billing_lines
            SET status='INVOICED', invoice_id=$3
          WHERE company_id=$1 AND job_id=$2 AND status IN ('PENDING','PRICED')`,
        [companyId, jobId, serviceInvId],
      );
      if ((updBilling.rowCount ?? 0) === 0) {
        const jobSvcs = await client.query<{ id: string; basis: string; quantity: string; approved_quantity: string | null; unit_price: string | null; currency_code: string | null }>(
          `SELECT id, basis, quantity::text, approved_quantity::text, unit_price::text, currency_code
             FROM external_job_services
            WHERE company_id=$1 AND job_id=$2`,
          [companyId, jobId],
        );
        for (const sv of jobSvcs.rows) {
          const pUnit = sv.basis === 'KG' ? 'KG' : sv.basis === 'FIXED' ? 'FIXED' : 'METER';
          const qty = Number(sv.approved_quantity ?? sv.quantity) || 0;
          const up = Number(sv.unit_price) || 0;
          await client.query(
            `INSERT INTO external_service_billing_lines
               (company_id, supplier_id, job_id, job_service_id, pricing_unit, billing_basis, rolls, sent_qty, received_qty, accepted_qty, defective_qty, billable_qty, unit_price, currency_code, total, status, invoice_id, priced_by, priced_at)
             VALUES ($1,$2,$3,$4,$5,'RECEIVED',$6,$7,$7,$7,0,$7,$8,$9,$10,'INVOICED',$11,$12,now())
             ON CONFLICT DO NOTHING`,
            [
              companyId,
              String(job.supplier_id),
              jobId,
              sv.id,
              pUnit,
              outRolls.length,
              qty,
              up,
              sv.currency_code || feeCcy,
              Math.round(qty * up * 100) / 100,
              serviceInvId,
              userId,
            ],
          );
        }
      }
    }
  }

  await client.query(
    `UPDATE external_jobs SET fee_posted_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
    [jobId, companyId],
  );
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(job.supplier_id),
    action: 'EXTERNAL_JOB_FEE_POSTED',
    categoryGroup: 'FINANCIAL',
    entityType: 'external_job',
    entityId: jobId,
    referenceType: 'EXTERNAL_JOB',
    referenceId: jobId,
    referenceNo: String(job.job_no),
    status: 'CONFIRMED',
    amount: Number(job.fee_amount),
    currencyCode: feeCcy,
    financialDelta: -Number(job.fee_amount),
    description: `ترحيل أجرة مهمة مصنعية ${job.job_no} — ${job.fee_amount} ${feeCcy}`,
    after: { jobNo: job.job_no, amount: Number(job.fee_amount), currencyCode: feeCcy },
    eventKey: `EJ_FEE:${jobId}`,
  });
}

export async function voidExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  jobId: string,
  reason: string | null,
): Promise<void> {
  const jobRow = await client.query(
    `SELECT * FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (jobRow.rows[0]) await assertFreshVersion(client, 'external_jobs', companyId, jobId, jobRow.rows[0].row_version);
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  const job = jobRow.rows[0];
  if (job.document_status === 'VOIDED') {
    throw Object.assign(new Error('المهمة ملغاة مسبقاً'), { code: 'INVALID_STATE' });
  }

  await assertExternalCostUnfrozen(client,companyId,jobId);
  await assertNoLifecycleReturns(client, companyId, jobId);

  if (job.document_status === 'DRAFT') {
    const dl = await client.query<{ roll_id: string }>('SELECT roll_id FROM external_job_lines WHERE job_id=$1 AND company_id=$2', [jobId, companyId]);
    for (const r of dl.rows) await releaseRollReservation(client, companyId, userId, r.roll_id, { type: 'EXTERNAL_JOB_DRAFT', id: jobId, number: String(job.job_no) });
    // المسودة الملغاة تبقى مستنداً VOIDED بسطورها وأتوابها ورقمها (لا حذف)؛ تُحرَّر أقفال الأتواب فقط.
    await client.query(`UPDATE external_jobs SET document_status='VOIDED', notes=COALESCE($3, notes), updated_at=now() WHERE id=$1 AND company_id=$2`, [jobId, companyId, reason ? `ملغاة: ${reason}` : null]);
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'SUPPLIER',
      partyId: String(job.supplier_id),
      action: 'EXTERNAL_JOB_VOIDED',
      categoryGroup: 'ADMIN',
      entityType: 'external_job',
      entityId: jobId,
      referenceType: 'EXTERNAL_JOB',
      referenceId: jobId,
      referenceNo: String(job.job_no),
      status: 'VOIDED',
      reason: reason ?? null,
      description: `إلغاء مسودة مهمة مصنعية رقم ${job.job_no}${reason ? ` — ${reason}` : ''}`,
      before: { documentStatus: 'DRAFT' },
      after: { documentStatus: 'VOIDED' },
      eventKey: `EJ_VD:${jobId}`,
    });
    return;
  }

  const lines = await client.query(
    `SELECT l.id, l.roll_id, l.line_status, fr.status AS roll_status
     FROM external_job_lines l
     INNER JOIN fabric_rolls fr ON fr.id = l.roll_id AND fr.company_id = l.company_id
     WHERE l.job_id=$1 AND l.company_id=$2 FOR UPDATE OF fr`,
    [jobId, companyId],
  );
  const anyReceived = lines.rows.some((r) => r.line_status !== 'SENT');
  if (anyReceived) {
    throw Object.assign(
      new Error('لا يمكن إلغاء مهمة استُلم منها سطر واحد على الأقل'),
      { code: 'INVALID_STATE' },
    );
  }

  for (const ln of lines.rows) {
    await client.query(
      `UPDATE fabric_rolls SET status='AVAILABLE', updated_at=now() WHERE id=$1 AND company_id=$2`,
      [ln.roll_id, companyId],
    );
    await client.query(
      `INSERT INTO inventory_movements (
         company_id, roll_id, movement_type, old_status, new_status,
         reference_type, reference_id, reference_no, notes, created_by_user_id
       ) VALUES ($1,$2,'STATUS_CHANGE','AT_EXTERNAL_JOB','AVAILABLE',$3,$4,$5,$6,$7)`,
      [companyId, ln.roll_id, 'EXTERNAL_JOB_VOID', jobId, String(job.job_no), `إلغاء مهمة خارجية ${job.job_no}`, userId],
    );
  }

  if (job.fee_posted_at) {
    await reverseExternalJobFeeGl(client, {
      companyId,
      jobId,
      jobNo: String(job.job_no),
      userId,
    });
  }

  await client.query(
    `UPDATE external_jobs SET document_status='VOIDED', notes=COALESCE($3, notes), updated_at=now() WHERE id=$1 AND company_id=$2`,
    [jobId, companyId, reason ? `ملغاة: ${reason}` : null],
  );
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(job.supplier_id),
    action: 'EXTERNAL_JOB_VOIDED',
    categoryGroup: 'ADMIN',
    entityType: 'external_job',
    entityId: jobId,
    referenceType: 'EXTERNAL_JOB',
    referenceId: jobId,
    referenceNo: String(job.job_no),
    status: 'VOIDED',
    amount: job.fee_posted_at && job.fee_amount != null ? Number(job.fee_amount) : null,
    currencyCode: job.fee_posted_at ? (job.fee_currency_code ?? null) : null,
    financialDelta: job.fee_posted_at && job.fee_amount != null ? Number(job.fee_amount) : null,
    reason: reason ?? null,
    description: `إلغاء مهمة مصنعية رقم ${job.job_no}${reason ? ` — ${reason}` : ''}`,
    before: { documentStatus: 'CONFIRMED' },
    after: { documentStatus: 'VOIDED' },
    eventKey: `EJ_VD:${jobId}`,
  });
}

// ─── "مصنعية" (Processing) — نفس جدول external_jobs، job_kind='PROCESSING' ─────

const prepTypeCreateSchema = z.object({
  name: z.string().min(1, 'الاسم مطلوب'),
  defaultWastePct: z.coerce.number().min(0).max(100).optional().nullable(),
  code: z.string().trim().max(50).optional().nullable(),
  description: z.string().trim().max(500).optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
  /** نطاق الخدمة: أقمشة/خيوط/كلاهما (توسعة للغزل والخيوط بنفس المنظومة). */
  domain: z.enum(['FABRIC', 'YARN', 'BOTH']).optional(),
});

const prepTypeUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  defaultWastePct: z.coerce.number().min(0).max(100).optional().nullable(),
  isActive: z.boolean().optional(),
  domain: z.enum(['FABRIC', 'YARN', 'BOTH']).optional(),
  code: z.string().trim().max(50).optional().nullable(),
  description: z.string().trim().max(500).optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});

export async function listPreparationTypes(
  db: DbQuery,
  companyId: string,
  includeInactive: boolean,
): Promise<Record<string, unknown>[]> {
  const where = includeInactive ? 'company_id=$1' : 'company_id=$1 AND is_active=true';
  const rows = await db.query(
    `SELECT id, name, default_waste_pct, is_active, code, description, sort_order, domain, created_at, updated_at
     FROM external_job_preparation_types WHERE ${where} ORDER BY sort_order ASC, name ASC`,
    [companyId],
  );
  return rows.rows as Record<string, unknown>[];
}

export async function createPreparationType(
  db: DbQuery,
  companyId: string,
  raw: unknown,
): Promise<Record<string, unknown>> {
  const input = prepTypeCreateSchema.parse(raw);
  const name = input.name.trim();
  const dup = await db.query(
    `SELECT id FROM external_job_preparation_types WHERE company_id=$1 AND lower(name)=lower($2)`,
    [companyId, name],
  );
  if (dup.rows.length) {
    throw Object.assign(new Error('يوجد نوع تجهيز بنفس الاسم مسبقاً'), { code: 'DUPLICATE' });
  }
  const row = await db.query(
    `INSERT INTO external_job_preparation_types (company_id, name, default_waste_pct, code, description, sort_order, domain)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING id, name, default_waste_pct, is_active, code, description, sort_order, domain, created_at, updated_at`,
    [companyId, name, input.defaultWastePct ?? null, input.code || null, input.description || null, input.sortOrder ?? 100, input.domain ?? 'FABRIC'],
  );
  return row.rows[0];
}

export async function updatePreparationType(
  db: DbQuery,
  companyId: string,
  id: string,
  raw: unknown,
): Promise<Record<string, unknown>> {
  const input = prepTypeUpdateSchema.parse(raw);
  const existing = await db.query(
    `SELECT id, name, default_waste_pct, is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2`,
    [id, companyId],
  );
  if (!existing.rows.length) throw Object.assign(new Error('نوع التجهيز غير موجود'), { code: 'NOT_FOUND' });

  const nextName = input.name !== undefined ? input.name.trim() : existing.rows[0].name;
  if (!nextName) throw Object.assign(new Error('الاسم مطلوب'), { code: 'VALIDATION' });
  if (input.name !== undefined) {
    const dup = await db.query(
      `SELECT id FROM external_job_preparation_types WHERE company_id=$1 AND lower(name)=lower($2) AND id<>$3`,
      [companyId, nextName, id],
    );
    if (dup.rows.length) {
      throw Object.assign(new Error('يوجد نوع تجهيز بنفس الاسم مسبقاً'), { code: 'DUPLICATE' });
    }
  }
  const nextWaste = input.defaultWastePct !== undefined ? input.defaultWastePct : existing.rows[0].default_waste_pct;
  const nextActive = input.isActive !== undefined ? input.isActive : existing.rows[0].is_active;

  const row = await db.query(
    `UPDATE external_job_preparation_types
     SET name=$3, default_waste_pct=$4, is_active=$5, code=CASE WHEN $6::boolean THEN $7 ELSE code END, description=CASE WHEN $8::boolean THEN $9 ELSE description END, sort_order=COALESCE($10, sort_order), domain=COALESCE($11, domain), updated_at=now()
     WHERE id=$1 AND company_id=$2
     RETURNING id, name, default_waste_pct, is_active, code, description, sort_order, domain, created_at, updated_at`,
    [id, companyId, nextName, nextWaste, nextActive, input.code !== undefined, input.code || null, input.description !== undefined, input.description || null, input.sortOrder ?? null, input.domain ?? null],
  );
  return row.rows[0];
}

const processingCreateSchema = z.object({
  supplierId: z.string().uuid(),
  fabricStage: z.enum(['RAW', 'FINISHED']),
  preparationTypeId: z.string().uuid().optional(),
  /** موعد الاستلام المتوقع (لحساب التأخير). */
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  sourceWarehouseId: z.string().uuid(),
  processDescription: z.string().optional().nullable(),
  /** نسبة الخيسان المتوقعة % — داخلية، لا تُطبع. */
  expectedShrinkagePercent: z.number().min(0).max(100).nullable().optional(),
  notes: z.string().optional().nullable(),
  rollIds: z.array(z.string().uuid()).min(1),
  // الورقة العامة (ملاحظة بشير): العرض ووزن المتر المربع خام/محضّر — اختيارية.
  rawWidthCm: z.number().nonnegative().max(100000).nullable().optional(),
  finishedWidthCm: z.number().nonnegative().max(100000).nullable().optional(),
  rawGsm: z.number().nonnegative().max(100000).nullable().optional(),
  finishedGsm: z.number().nonnegative().max(100000).nullable().optional(),
  lineReferences: z.array(externalLineReferenceSchema).optional(),
  traceabilityOnly: z.boolean().default(false),
  /** قرار بشير: حفظ كمسودة (تحجز الأتواب بلا حركة مخزون) أو إرسال مباشر. */
  saveAsDraft: z.boolean().optional(),
  /** موقع المورد المختار للإرسالية (اختياري): تُحفظ لقطة الاسم والرابط على المستند. */
  locationId: z.string().uuid().nullable().optional(),
});

export async function createProcessingExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  raw: unknown,
): Promise<{
  id: string;
  jobNo: string;
  supplierOrderNo: number;
  totalRolls: number;
  totalM: number;
  totalKg: number;
}> {
  const input0 = processingCreateSchema.parse(raw);
  // نوع التجهيز الأساسي (للتوافق مع النموذج القديم) = أول خدمة مختارة من خدمات المورد عند عدم تحديده.
  const firstSvc = z.object({ services: z.array(z.object({ serviceId: z.string().uuid().optional() }).passthrough()).optional() }).passthrough().parse(raw).services?.find((s) => s.serviceId)?.serviceId;
  const prepId = input0.preparationTypeId ?? firstSvc;
  if (!prepId) throw Object.assign(new Error('اختر خدمة المصنعية'), { code: 'VALIDATION' });
  const input = { ...input0, preparationTypeId: prepId };
  const lifecycleInput = z.object({ previousJobId: z.string().uuid().nullable().optional() }).parse(raw);
  // إعادة إرسال لجهة المصنعية (إعادة تحضير مجانية / تبديل / إعادة بمصنعية مدفوعة): بنوع يختاره المستخدم صراحةً، مرتبطة بالإرسالية الأصلية
  const rework = z.object({ reworkKind: z.enum(['FREE_REDO', 'REPLACEMENT', 'PAID_REDO']).nullable().optional(), reworkReason: z.string().trim().max(2000).nullable().optional() }).parse(raw);
  if (rework.reworkKind) {
    if (!lifecycleInput.previousJobId) throw Object.assign(new Error('إعادة الإرسال تتطلب تحديد الإرسالية الأصلية'), { code: 'VALIDATION' });
    if (!rework.reworkReason?.trim() || rework.reworkReason.trim().length < 3) throw Object.assign(new Error('اكتب سبب إعادة الإرسال'), { code: 'VALIDATION' });
    const orig = await client.query(`SELECT supplier_id FROM external_jobs WHERE id=$1 AND company_id=$2 AND job_kind='PROCESSING' AND document_status='CONFIRMED'`, [lifecycleInput.previousJobId, companyId]);
    if (!orig.rows.length) throw Object.assign(new Error('الإرسالية الأصلية غير صالحة'), { code: 'VALIDATION' });
    if (orig.rows[0].supplier_id !== input.supplierId) throw Object.assign(new Error('إعادة الإرسال لنفس جهة المصنعية الأصلية فقط'), { code: 'VALIDATION' });
    const ids = [...new Set(input.rollIds)];
    const back = await client.query(`SELECT count(DISTINCT result_roll_id)::int AS n FROM external_job_return_lines WHERE company_id=$1 AND job_id=$2 AND result_roll_id = ANY($3::uuid[])`, [companyId, lifecycleInput.previousJobId, ids]);
    if (Number(back.rows[0].n) !== ids.length) throw Object.assign(new Error('كل أتواب إعادة الإرسال يجب أن تكون راجعة من الإرسالية الأصلية'), { code: 'VALIDATION' });
  }
  const isDraft = input0.saveAsDraft === true;
  if (isDraft && rework.reworkKind) throw Object.assign(new Error('إعادة الإرسال لا تُحفظ كمسودة — نفّذها بإرسال مباشر'), { code: 'VALIDATION' });
  const rollIds = [...new Set(input.rollIds)];
  const refs = await validateExternalReferences(client, companyId, rollIds, input.lineReferences ?? []);
  const mixedOrigins=!isDraft&&input.traceabilityOnly?await mixedExternalOrigins(client,companyId,rollIds):[];
  const manufacturingOrder = isDraft || input.traceabilityOnly ? null : await manufacturingDispatchOrder(client, companyId, rollIds);

  const supplierRow = await client.query<{ is_processing_party: boolean; is_active: boolean }>(
    `SELECT is_processing_party, is_active FROM suppliers WHERE id=$1 AND company_id=$2`,
    [input.supplierId, companyId],
  );
  if (!supplierRow.rows.length) throw Object.assign(new Error('المورد غير موجود'), { code: 'NOT_FOUND' });
  if (!supplierRow.rows[0].is_processing_party) {
    throw Object.assign(new Error('هذا المورد ليس جهة تجهيز (مصبغة/مطبعة)'), { code: 'VALIDATION' });
  }
  if (!supplierRow.rows[0].is_active) {
    throw Object.assign(new Error('هذا المورد غير نشط'), { code: 'VALIDATION' });
  }

  const prepRow = await client.query<{ is_active: boolean }>(
    `SELECT is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2`,
    [input.preparationTypeId, companyId],
  );
  if (!prepRow.rows.length) throw Object.assign(new Error('نوع التجهيز غير موجود'), { code: 'NOT_FOUND' });
  if (!prepRow.rows[0].is_active) {
    throw Object.assign(new Error('نوع التجهيز غير فعّال'), { code: 'VALIDATION' });
  }

  const whRow = await client.query<{ is_active: boolean; fabric_stage: string | null }>(
    `SELECT is_active, fabric_stage FROM warehouses WHERE id=$1 AND company_id=$2`,
    [input.sourceWarehouseId, companyId],
  );
  if (!whRow.rows.length) throw Object.assign(new Error('المستودع غير موجود'), { code: 'NOT_FOUND' });
  if (!whRow.rows[0].is_active) {
    throw Object.assign(new Error('المستودع غير نشط'), { code: 'VALIDATION' });
  }
  if (whRow.rows[0].fabric_stage !== input.fabricStage) {
    const current = whRow.rows[0].fabric_stage;
    throw Object.assign(
      new Error(
        current == null
          ? 'هذا المستودع غير مُصنَّف (خام/جاهز) بعد — صنّفه أولاً من إعدادات المستودعات'
          : `هذا المستودع مُصنَّف "${current === 'RAW' ? 'خام' : 'جاهز'}" ولا يطابق مرحلة المهمة المختارة`,
      ),
      { code: 'VALIDATION' },
    );
  }

  const rollsRes = await client.query<{
    id: string;
    barcode: string;
    status: string;
    warehouse_id: string;
    length_m: string;
    color_id: string | null;
    actual_weight_kg: string | null;
    calculated_weight_kg: string | null;
    entry_basis: string;
  }>(
    `SELECT id, barcode, status, warehouse_id, length_m, color_id, actual_weight_kg, calculated_weight_kg, entry_basis
     FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`,
    [companyId, rollIds],
  );
  const rollsById = new Map(rollsRes.rows.map((r) => [r.id, r]));

  for (const rollId of rollIds) {
    const roll = rollsById.get(rollId);
    if (!roll) {
      throw Object.assign(new Error('أحد الأتواب المختارة غير موجود بهذه الشركة'), { code: 'NOT_FOUND' });
    }
    // مهمة واحدة = وحدة واحدة: إما كل الأتواب بالأمتار أو كلها بالوزن (كغ) — لا يُجمع متر مع كيلو
    if ((roll.entry_basis === 'WEIGHT') !== (rollsRes.rows[0].entry_basis === 'WEIGHT')) {
      throw Object.assign(new Error(`لا يمكن خلط أتواب بالأمتار وأتواب بالوزن (كيلو) في إرسالية واحدة — أرسل كل نوع بإرسالية مستقلة (الثوب ${roll.barcode})`), { code: 'VALIDATION' });
    }
    if (roll.warehouse_id !== input.sourceWarehouseId) {
      throw Object.assign(new Error(`الثوب ${roll.barcode} ليس بالمستودع المصدر المحدَّد`), { code: 'INVALID_STOCK' });
    }
    await assertNoQualityHold(client, companyId, rollId);
    // A rework decision never exposes the roll to sales. Only a linked next stage can claim it.
    if (roll.status === 'DAMAGED' && lifecycleInput.previousJobId) {
      const approved = await client.query(`SELECT 1 FROM external_job_return_lines
        WHERE company_id=$1 AND result_roll_id=$2 AND job_id=$3 AND resolution='REWORK'`, [companyId, rollId, lifecycleInput.previousJobId]);
      if (approved.rows.length) roll.status = 'AVAILABLE';
    }
    if (roll.status !== 'AVAILABLE') {
      throw Object.assign(
        new Error(`الثوب ${roll.barcode} غير متاح حالياً (الحالة: ${roll.status})`),
        { code: 'INVALID_STOCK' },
      );
    }
    if (Number(roll.length_m) <= 0) {
      throw Object.assign(new Error(`الثوب ${roll.barcode} بطول صفر — لا يمكن إرساله`), { code: 'INVALID_STOCK' });
    }
    const openLine = await client.query(
      `SELECT 1 FROM external_job_lines l JOIN external_jobs ej ON ej.id=l.job_id AND ej.company_id=l.company_id
        WHERE l.company_id=$1 AND l.roll_id=$2 AND l.line_status='SENT' AND ej.document_status<>'VOIDED'`,
      [companyId, rollId],
    );
    if (openLine.rows.length) {
      throw Object.assign(
        new Error(`الثوب ${roll.barcode} مرتبط بمهمة خارجية مفتوحة أخرى`),
        { code: 'INVALID_STOCK' },
      );
    }
  }

  const jobNo = await generateSequentialDocumentNo(client, companyId, 'EXTERNAL_JOB');
  const supplierOrderNo = await generateSupplierOrderNo(client, companyId, input.supplierId);

  const ins = await client.query<{ id: string }>(
    `INSERT INTO external_jobs (
       company_id, job_no, supplier_id, sent_date, notes, document_status,
       job_kind, fabric_stage, preparation_type_id, source_warehouse_id,
       supplier_order_no, process_description, created_by_user_id,
       raw_width_cm, finished_width_cm, raw_gsm, finished_gsm, due_date, qty_unit, expected_shrinkage_percent, draft_payload
     ) VALUES ($1,$2,$3,current_date,$4,$18,'PROCESSING',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$19::jsonb)
     RETURNING id`,
    [
      companyId,
      jobNo,
      input.supplierId,
      cleanText(input.notes) || null,
      input.fabricStage,
      input.preparationTypeId,
      input.sourceWarehouseId,
      supplierOrderNo,
      cleanText(input.processDescription) || null,
      userId,
      input.rawWidthCm ?? null,
      input.finishedWidthCm ?? null,
      input.rawGsm ?? null,
      input.finishedGsm ?? null,
      input.dueDate ?? null,
      rollsRes.rows[0]?.entry_basis === 'WEIGHT' ? 'KG' : 'M',
      input.expectedShrinkagePercent ?? null,
      isDraft ? 'DRAFT' : 'CONFIRMED',
      isDraft ? JSON.stringify(raw) : null,
    ],
  );
  const jobId = ins.rows[0].id;
  if (input.locationId) {
    const loc = await client.query<{ id: string; name: string; maps_url: string }>(
      `SELECT id, name, maps_url FROM party_locations WHERE id=$1 AND company_id=$2 AND party_kind='SUPPLIER' AND party_id=$3 AND is_active`,
      [input.locationId, companyId, input.supplierId]);
    if (!loc.rows.length) throw Object.assign(new Error('موقع المورد المختار غير صالح'), { code: 'VALIDATION' });
    await client.query(`UPDATE external_jobs SET dispatch_location_id=$2, dispatch_location_name=$3, dispatch_location_url=$4 WHERE id=$1`, [jobId, loc.rows[0].id, loc.rows[0].name, loc.rows[0].maps_url]);
  }

  let totalM = 0;
  let totalKg = 0;
  for (const rollId of rollIds) {
    const roll = rollsById.get(rollId)!;
    totalM += Number(roll.length_m);
    totalKg += Number(roll.actual_weight_kg ?? roll.calculated_weight_kg ?? 0);

    await client.query(
      `INSERT INTO external_job_lines
         (job_id, company_id, roll_id, sent_item_id, sent_color_id, sent_length_m, sent_weight_kg, sent_barcode, sent_lot_no, sent_design_code, sent_color_code, line_status)
       SELECT $1, $2, fr.id, fr.item_id, fr.color_id, fr.length_m,
              COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg),
              fr.barcode,
              NULLIF(btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)), ''),
              COALESCE(NULLIF(btrim(fi.design_no), ''), NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), '')),
              NULLIF(btrim(fc.color_code), ''),
              'SENT'
         FROM fabric_rolls fr
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id
         LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.id = $3 AND fr.company_id = $2`,
      [jobId, companyId, rollId],
    );
    if (isDraft) await reserveRoll(client, companyId, userId, rollId, { type: 'EXTERNAL_JOB_DRAFT', id: jobId, number: jobNo });
    else await sendRollToExternalJob(client, companyId, userId, rollId, jobId, jobNo);
  }

  await saveExternalReferences(client, companyId, jobId, refs);
  if (refs.length || input.traceabilityOnly) await insertAuditLog(client, companyId, userId, 'EXTERNAL_JOB_TRACEABILITY', jobId, { refs, traceabilityOnly: input.traceabilityOnly });
  if (input.traceabilityOnly) await client.query('UPDATE external_jobs SET traceability_only=true WHERE company_id=$1 AND id=$2', [companyId, jobId]);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: input.supplierId,
    action: 'EXTERNAL_JOB_CREATED',
    categoryGroup: 'ADMIN',
    entityType: 'external_job',
    entityId: jobId,
    referenceType: 'EXTERNAL_JOB',
    referenceId: jobId,
    referenceNo: jobNo,
    status: isDraft ? 'DRAFT' : 'CONFIRMED',
    description: `${isDraft ? 'إنشاء مسودة مهمة مصنعية' : 'إنشاء واعتماد مهمة مصنعية'} رقم ${jobNo} (${rollIds.length} ثوب — ${rollsRes.rows[0]?.entry_basis === 'WEIGHT' ? `${round2(totalM)} كغ` : `${round2(totalM)} م`})`,
    after: { jobNo, supplierOrderNo, documentStatus: isDraft ? 'DRAFT' : 'CONFIRMED', rolls: rollIds.length, totalM: round2(totalM), totalKg: round2(totalKg) },
    eventKey: `EJ_CR:${jobId}`,
  });
  if (isDraft) return { id: jobId, jobNo, supplierOrderNo, totalRolls: rollIds.length, totalM: round2(totalM), totalKg: round2(totalKg) };
  if(input.traceabilityOnly)await registerMixedCost(client,companyId,jobId,mixedOrigins);
  await initializeManufacturing(client, companyId, jobId, raw);
  if (rework.reworkKind) {
    await client.query('UPDATE external_jobs SET rework_kind=$3, rework_reason=$4 WHERE id=$1 AND company_id=$2', [jobId, companyId, rework.reworkKind, rework.reworkReason!.trim()]);
    await insertAuditLog(client, companyId, userId, 'EXTERNAL_JOB_REWORK', jobId, { kind: rework.reworkKind, previousJobId: lifecycleInput.previousJobId, rolls: rollIds.length, reason: rework.reworkReason });
  }
  if (manufacturingOrder) await linkManufacturingExternal(client,companyId,userId!,manufacturingOrder,jobId);
  return {
    id: jobId,
    jobNo,
    supplierOrderNo,
    totalRolls: rollIds.length,
    totalM: round2(totalM),
    totalKg: round2(totalKg),
  };
}

const processingEditSchema = z.object({
  password: z.string().min(1, 'كلمة المرور مطلوبة'),
  processDescription: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  preparationTypeId: z.string().uuid().optional(),
  expectedShrinkagePercent: z.number().min(0).max(100).nullable().optional(),
});

export async function editProcessingExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string,
  jobId: string,
  raw: unknown,
): Promise<void> {
  const input = processingEditSchema.parse(raw);
  await verifyCurrentUserPassword(client, userId, input.password);

  const jobRow = await client.query(
    `SELECT * FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [jobId, companyId],
  );
  if (jobRow.rows[0]) await assertFreshVersion(client, 'external_jobs', companyId, jobId, jobRow.rows[0].row_version);
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  const job = jobRow.rows[0];
  if (job.job_kind !== 'PROCESSING') {
    throw Object.assign(new Error('هذا الإجراء خاص بمهام المصنعية فقط'), { code: 'VALIDATION' });
  }
  await assertNoLifecycleReturns(client, companyId, jobId);
  const anyNotSent = await client.query(
    `SELECT 1 FROM external_job_lines WHERE job_id=$1 AND company_id=$2 AND line_status<>'SENT' LIMIT 1`,
    [jobId, companyId],
  );
  if (anyNotSent.rows.length) {
    throw Object.assign(new Error('لا يمكن تعديل مهمة بدأ استلام أتوابها'), { code: 'INVALID_STATE' });
  }

  if (input.preparationTypeId) {
    const prepRow = await client.query<{ is_active: boolean }>(
      `SELECT is_active FROM external_job_preparation_types WHERE id=$1 AND company_id=$2`,
      [input.preparationTypeId, companyId],
    );
    if (!prepRow.rows.length) throw Object.assign(new Error('نوع التجهيز غير موجود'), { code: 'NOT_FOUND' });
    if (!prepRow.rows[0].is_active) throw Object.assign(new Error('نوع التجهيز غير فعّال'), { code: 'VALIDATION' });
  }

  const before = {
    processDescription: job.process_description,
    notes: job.notes,
    preparationTypeId: job.preparation_type_id,
  };

  await client.query(
    `UPDATE external_jobs
     SET process_description = COALESCE($3, process_description),
         notes = COALESCE($4, notes),
         preparation_type_id = COALESCE($5, preparation_type_id),
         expected_shrinkage_percent = CASE WHEN $6::boolean THEN $7::numeric ELSE expected_shrinkage_percent END,
         updated_at = now()
     WHERE id=$1 AND company_id=$2`,
    [
      jobId,
      companyId,
      input.processDescription !== undefined ? cleanText(input.processDescription) || null : null,
      input.notes !== undefined ? cleanText(input.notes) || null : null,
      input.preparationTypeId ?? null,
      input.expectedShrinkagePercent !== undefined,
      input.expectedShrinkagePercent ?? null,
    ],
  );

  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(job.supplier_id),
    action: 'EXTERNAL_JOB_EDITED',
    categoryGroup: 'ADMIN',
    entityType: 'external_job',
    entityId: jobId,
    referenceType: 'EXTERNAL_JOB',
    referenceId: jobId,
    referenceNo: String(job.job_no),
    status: String(job.document_status ?? 'CONFIRMED'),
    description: `تعديل بيانات مهمة المصنعية ${job.job_no}`,
    before,
    after: {
      processDescription: input.processDescription ?? before.processDescription,
      notes: input.notes ?? before.notes,
      preparationTypeId: input.preparationTypeId ?? before.preparationTypeId,
    },
  });
}

const processingVoidSchema = z.object({
  password: z.string().min(1, 'كلمة المرور مطلوبة'),
  reason: z.string().optional().nullable(),
});

export async function voidProcessingExternalJob(
  client: PoolClient,
  companyId: string,
  userId: string,
  jobId: string,
  raw: unknown,
): Promise<void> {
  const input = processingVoidSchema.parse(raw);
  await verifyCurrentUserPassword(client, userId, input.password);

  const jobRow = await client.query(
    `SELECT job_kind FROM external_jobs WHERE id=$1 AND company_id=$2`,
    [jobId, companyId],
  );
  if (!jobRow.rows.length) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  if (jobRow.rows[0].job_kind !== 'PROCESSING') {
    throw Object.assign(new Error('هذا الإجراء خاص بمهام المصنعية فقط'), { code: 'VALIDATION' });
  }

  const linesBefore = await client.query<{ roll_id: string }>(
    `SELECT roll_id FROM external_job_lines WHERE job_id=$1 AND company_id=$2`,
    [jobId, companyId],
  );

  await voidExternalJob(client, companyId, userId, jobId, input.reason ?? null);

  await insertAuditLog(client, companyId, userId, 'EXTERNAL_JOB_PROCESSING_VOID', jobId, {
    rollIds: linesBefore.rows.map((r) => r.roll_id),
    reason: input.reason ?? null,
  });
}


type DraftServiceRow = { serviceId?: string; name?: string; quantity: number | string; basis: string; scopeType?: string; scopeItemId?: string | null; scopeRollIds?: string[]; [k: string]: unknown };
type DraftSentRow = { roll_id: string; item_id: string | null; m: number; kg: number | null };
export type DraftServiceQuantity = { name: string; basis: string; before: number; quantity: number; sent: number | null; state: 'FOLLOWED' | 'MANUAL' };

const near = (a: number, b: number) => Math.abs(a - b) < 0.0015;
function draftServiceScope(s: DraftServiceRow, rows: DraftSentRow[]): DraftSentRow[] {
  if (s.scopeType === 'ROLLS') return rows.filter((x) => (s.scopeRollIds ?? []).includes(x.roll_id));
  if (s.scopeType === 'ITEM') return rows.filter((x) => x.item_id === s.scopeItemId);
  return rows;
}
const sumM = (rows: DraftSentRow[]) => Math.round(rows.reduce((n, x) => n + x.m, 0) * 1000) / 1000;
/** كمية الخدمة من الأتواب المرسلة بوحدتها؛ null = الوزن غير معروف لتوب منها فلا يُخمَّن. */
function sentServiceQuantity(basis: string, rows: DraftSentRow[], kgJob: boolean): number | null {
  if (basis === 'FIXED') return 1;
  if (basis === 'ROLL') return rows.length;
  if (basis === 'KG' && !kgJob) return rows.every((x) => (x.kg ?? 0) > 0) ? Math.round(rows.reduce((n, x) => n + x.kg!, 0) * 1000) / 1000 : null;
  return sumM(rows);
}

/**
 * C-048: كمية الخدمة في المسودة تتبع الأتواب المرسلة. إن خالفت الكميةُ مجموعَ الأتواب
 * قبل التعديل فقد أدخلها الموظف يدوياً: تبقى كما هي ويُعاد تنبيه بالفرق.
 */
async function followDraftServiceQuantities(client: PoolClient, companyId: string, jobId: string, payload: Record<string, unknown>, kgJob: boolean, before: DraftSentRow[], after: DraftSentRow[]): Promise<DraftServiceQuantity[]> {
  const services = Array.isArray(payload.services) ? (payload.services as DraftServiceRow[]) : [];
  if (!services.length) return [];
  const names = new Map((await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM external_job_preparation_types WHERE company_id=$1 AND id = ANY($2::uuid[])',
    [companyId, services.map((s) => s.serviceId).filter(Boolean)])).rows.map((x) => [x.id, x.name]));
  const out: DraftServiceQuantity[] = [];
  const next = services.map((s) => {
    const name = (s.serviceId && names.get(s.serviceId)) || s.name || 'مصنعية';
    const was = draftServiceScope(s, before);
    const now = draftServiceScope(s, after);
    if (was.length && !now.length) throw Object.assign(new Error(`لا يبقى أي توب ضمن خدمة «${name}» بعد هذا التعديل؛ أبقِ توباً من أتوابها أو ألغِ المسودة`), { code: 'VALIDATION' });
    const qty = Number(s.quantity);
    const auto = [sentServiceQuantity(s.basis, was, kgJob), ...(s.basis === 'KG' ? [sumM(was)] : [])].some((v) => v !== null && near(v, qty));
    const sent = sentServiceQuantity(s.basis, now, kgJob);
    const follow = auto && sent !== null && sent > 0;
    const quantity = follow ? sent : qty;
    // المبلغ الثابت لا يقاس بالأتواب، والمطابق للمرسل لا يحتاج تنبيهاً
    if (s.basis !== 'FIXED' && (follow ? !near(quantity, qty) : sent === null || !near(sent, qty))) out.push({ name, basis: s.basis, before: qty, quantity, sent, state: follow ? 'FOLLOWED' : 'MANUAL' });
    return { ...s, quantity, ...(s.scopeType === 'ROLLS' ? { scopeRollIds: now.map((x) => x.roll_id) } : {}) };
  });
  await client.query('UPDATE external_jobs SET draft_payload=$3::jsonb WHERE id=$1 AND company_id=$2', [jobId, companyId, JSON.stringify({ ...payload, services: next })]);
  return out;
}

/** تعديل أتواب مسودة المصنعية: إضافة/إزالة مع حجز المضاف وتحرير المزال. لا تتغير المسودة المؤكدة. */
export async function updateExternalJobDraftRolls(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  jobId: string,
  rollIds: string[],
): Promise<{ added: number; removed: number; services: DraftServiceQuantity[] }> {
  const ids = [...new Set(rollIds)];
  if (!ids.length) throw Object.assign(new Error('يجب أن تبقى في المسودة ثوب واحد على الأقل (أو ألغِ المسودة)'), { code: 'VALIDATION' });
  const job = (await client.query('SELECT id,job_no,document_status,job_kind,qty_unit,draft_payload FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE', [jobId, companyId])).rows[0];
  if (!job) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  if (job.document_status !== 'DRAFT') throw Object.assign(new Error('لا يُعدَّل إلا المسودة'), { code: 'INVALID_STATE' });
  const owner = { type: 'EXTERNAL_JOB_DRAFT' as const, id: jobId, number: String(job.job_no) };
  const sentRows = async () => (await client.query<DraftSentRow>('SELECT roll_id, sent_item_id AS item_id, sent_length_m::float AS m, sent_weight_kg::float AS kg FROM external_job_lines WHERE job_id=$1 AND company_id=$2', [jobId, companyId])).rows;
  const before = await sentRows();
  const cur = before.map((r) => r.roll_id);
  const toAdd = ids.filter((r) => !cur.includes(r));
  const toRemove = cur.filter((r) => !ids.includes(r));
  for (const rollId of toAdd) {
    const r = (await client.query<{ entry_basis: string }>('SELECT entry_basis FROM fabric_rolls WHERE id=$1 AND company_id=$2', [rollId, companyId])).rows[0];
    if (!r) throw Object.assign(new Error('الثوب غير موجود'), { code: 'NOT_FOUND' });
    if (r.entry_basis === 'WEIGHT') throw Object.assign(new Error('هذا التوب مُدخل بالوزن (كيلو) — لا يدخل هذا المسار'), { code: 'VALIDATION' });
    await reserveRoll(client, companyId, userId, rollId, owner);
    await client.query(
      `INSERT INTO external_job_lines
         (job_id, company_id, roll_id, sent_item_id, sent_color_id, sent_length_m, sent_weight_kg, sent_barcode, sent_lot_no, sent_design_code, sent_color_code)
       SELECT $1, $2, fr.id, fr.item_id, fr.color_id, fr.length_m,
              COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg),
              fr.barcode,
              NULLIF(btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)), ''),
              COALESCE(NULLIF(btrim(fi.design_no), ''), NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), '')),
              NULLIF(btrim(fc.color_code), '')
         FROM fabric_rolls fr
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id
         LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.id = $3 AND fr.company_id = $2`,
      [jobId, companyId, rollId],
    );
  }
  for (const rollId of toRemove) {
    await releaseRollReservation(client, companyId, userId, rollId, owner);
    await client.query('DELETE FROM external_job_lines WHERE job_id=$1 AND company_id=$2 AND roll_id=$3', [jobId, companyId, rollId]);
  }
  await client.query('UPDATE external_jobs SET updated_at=now() WHERE id=$1 AND company_id=$2', [jobId, companyId]);
  const services = await followDraftServiceQuantities(client, companyId, jobId, job.draft_payload ?? {}, job.qty_unit === 'KG', before, await sentRows());
  return { added: toAdd.length, removed: toRemove.length, services };
}

/** C-057: تعديل كمية الخدمة في مسودة المصنعية وحفظها في draft_payload (فارغ/null يعيد ربطها بكمية الأتواب المرسلة). */
export async function updateExternalJobDraftServices(
  client: PoolClient,
  companyId: string,
  jobId: string,
  quantities: Array<number | null>,
): Promise<{ services: DraftServiceQuantity[] }> {
  const job = (await client.query('SELECT id,document_status,qty_unit,draft_payload FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE', [jobId, companyId])).rows[0];
  if (!job) throw Object.assign(new Error('المهمة غير موجودة'), { code: 'NOT_FOUND' });
  if (job.document_status !== 'DRAFT') throw Object.assign(new Error('لا يُعدَّل إلا المسودة'), { code: 'INVALID_STATE' });
  const payload = (job.draft_payload ?? {}) as Record<string, unknown>;
  const services = Array.isArray(payload.services) ? (payload.services as DraftServiceRow[]) : [];
  if (quantities.length !== services.length) {
    throw Object.assign(new Error('عدد كميات الخدمات لا يطابق خدمات المسودة'), { code: 'VALIDATION' });
  }
  if (!services.length) return { services: [] };
  const rows = (await client.query<DraftSentRow>('SELECT roll_id, sent_item_id AS item_id, sent_length_m::float AS m, sent_weight_kg::float AS kg FROM external_job_lines WHERE job_id=$1 AND company_id=$2', [jobId, companyId])).rows;
  const kgJob = job.qty_unit === 'KG';
  const names = new Map((await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM external_job_preparation_types WHERE company_id=$1 AND id = ANY($2::uuid[])',
    [companyId, services.map((s) => s.serviceId).filter(Boolean)])).rows.map((x) => [x.id, x.name]));
  const out: DraftServiceQuantity[] = [];
  const next = services.map((s, idx) => {
    const name = (s.serviceId && names.get(s.serviceId)) || s.name || 'مصنعية';
    const beforeQty = Number(s.quantity);
    if (s.basis === 'FIXED') return { ...s, quantity: 1 };
    const scoped = draftServiceScope(s, rows);
    const sent = sentServiceQuantity(s.basis, scoped, kgJob);
    const rawQty = quantities[idx];
    let quantity: number;
    if (rawQty === null) {
      if (sent === null || !(sent > 0)) {
        throw Object.assign(new Error(`لا يمكن احتساب كمية خدمة «${name}» تلقائياً لأن وزن أحد الأتواب غير معروف`), { code: 'VALIDATION' });
      }
      quantity = sent;
    } else {
      const parsed = Number(rawQty);
      if (!Number.isFinite(parsed) || !(parsed > 0)) {
        throw Object.assign(new Error('كمية الخدمة يجب أن تكون أكبر من صفر'), { code: 'VALIDATION' });
      }
      quantity = Math.round(parsed * 1000) / 1000;
    }
    const isAutoMatch = sent !== null && near(sent, quantity);
    if (!isAutoMatch) {
      out.push({ name, basis: s.basis, before: beforeQty, quantity, sent, state: 'MANUAL' });
    }
    return { ...s, quantity };
  });
  await client.query('UPDATE external_jobs SET draft_payload=$3::jsonb, updated_at=now() WHERE id=$1 AND company_id=$2', [
    jobId,
    companyId,
    JSON.stringify({ ...payload, services: next }),
  ]);
  return { services: out };
}
