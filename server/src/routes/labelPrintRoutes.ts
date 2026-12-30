import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { displayMaterialCode } from '../utils/displayMaterialCode.js';
import { logPrintRequest, setPrintResult } from '../services/stickerPrintLog.js';

// ─── Types ─────────────────────────────────────────────────────────────────

interface RollLabelRow {
  id: string; barcode: string; roll_no: string | null;
  item_name: string | null; internal_code: string | null; supplier_code: string | null;
  color_name_ar: string | null; color_name_tr: string | null; color_code: string | null;
  supplier_color_code: string | null; variant_code: string | null;
  length_m: string | null; width_cm: string | null; gsm: string | null; entry_basis?: string;
  calculated_weight_kg: string | null; actual_weight_kg: string | null;
  supplier_name: string | null; warehouse_name: string | null; location_name: string | null;
  batch_no: string | null; lot_no: string | null; container_no: string | null;
  purchase_invoice_no: string | null; supplier_roll_ref: string | null;
  status: string; currency_code: string | null; unit_cost: string | null;
}

function toDto(row: RollLabelRow) {
  const toNum = (value: string | null): number | null => (value !== null ? parseFloat(value) : null);
  // توب مُدخل بالوزن: لا أمتار على اللصاقة ولا في رمز QR (الكمية بالكيلو في حقل الوزن)
  const lengthM = row.entry_basis === 'WEIGHT' ? null : toNum(row.length_m);
  const entryBasis = row.entry_basis === 'WEIGHT' ? 'WEIGHT' : 'LENGTH';
  const weightKg = toNum(row.actual_weight_kg) ?? toNum(row.calculated_weight_kg);
  const widthCm = toNum(row.width_cm);
  const gsm = toNum(row.gsm);
  const compactQrValue = (value: unknown): string =>
    String(value ?? '')
      .replace(/[|\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const colorForQr = row.color_name_tr || row.color_code || row.supplier_color_code || row.color_name_ar;
  const materialCodeForDisplay = displayMaterialCode({
    internalCode: row.internal_code,
    supplierCode: row.supplier_code,
  });
  const qrPayload = [
    compactQrValue(row.barcode),
    compactQrValue(row.item_name),
    compactQrValue(materialCodeForDisplay || row.internal_code || row.supplier_code),
    compactQrValue(colorForQr),
    compactQrValue(row.color_code || row.supplier_color_code),
    compactQrValue(lengthM),
    compactQrValue(weightKg),
  ].join('|');

  return {
    rollId: row.id,
    barcode: row.barcode,
    qrPayload,
    rollNo: row.roll_no,
    itemName: row.item_name,
    internalCode: row.internal_code,
    supplierCode: row.supplier_code,
    colorNameAr: row.color_name_ar,
    colorNameTr: row.color_name_tr,
    colorCode: row.color_code,
    supplierColorCode: row.supplier_color_code,
    variantCode: row.variant_code,
    lengthM,
    entryBasis,
    widthCm,
    gsm,
    calculatedWeightKg: toNum(row.calculated_weight_kg),
    actualWeightKg: toNum(row.actual_weight_kg),
    supplierName: row.supplier_name,
    warehouseName: row.warehouse_name,
    locationName: row.location_name,
    batchNo: row.batch_no,
    /** اللوط الفعلي (lot_no المستورد، أو batch_no للأتواب اليدوية) — يظهر على اللصاقة. */
    lotNo: row.lot_no,
    containerNo: row.container_no,
    purchaseInvoiceNo: row.purchase_invoice_no,
    supplierRollRef: row.supplier_roll_ref,
    status: row.status,
    currencyCode: row.currency_code,
    unitCost: row.unit_cost !== null ? parseFloat(row.unit_cost) : null,
  };
}

const ROLL_LABEL_SELECT = `
  SELECT
    fr.id, fr.barcode, fr.roll_no,
    fi.name          AS item_name,
    fi.internal_code,
    fi.supplier_code,
    fc.name_ar       AS color_name_ar,
    fc.name_tr       AS color_name_tr,
    fc.color_code,
    fc.supplier_color_code,
    fv.variant_code,
    fr.length_m, fr.width_cm, fr.gsm, fr.entry_basis,
    fr.calculated_weight_kg, fr.actual_weight_kg,
    s.name           AS supplier_name,
    w.name           AS warehouse_name,
    wl.name          AS location_name,
    fr.batch_no, COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END) AS lot_no, fr.container_no,
    fr.purchase_invoice_no, fr.supplier_roll_ref,
    fr.status, fr.currency_code, fr.unit_cost
  FROM fabric_rolls fr
  LEFT JOIN fabric_items fi          ON fi.id  = fr.item_id
  LEFT JOIN fabric_colors fc         ON fc.id  = fr.color_id
  LEFT JOIN fabric_item_variants fv  ON fv.id  = fr.variant_id
  LEFT JOIN suppliers s              ON s.id   = fr.supplier_id
  LEFT JOIN warehouses w             ON w.id   = fr.warehouse_id
  LEFT JOIN warehouse_locations wl   ON wl.id  = fr.location_id
`;

// ─── Plugin ─────────────────────────────────────────────────────────────────

export const labelPrintRoutes: FastifyPluginAsync = async (app) => {

  // ── A. List templates ───────────────────────────────────────────────────
  app.get('/templates', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const rows = await pool.query(
      `SELECT * FROM label_templates WHERE company_id=$1 AND is_active=true ORDER BY is_default DESC, name ASC`,
      [companyId],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  // ── B. Default template ─────────────────────────────────────────────────
  app.get('/templates/default', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const row = await pool.query(
      `SELECT * FROM label_templates WHERE company_id=$1 AND is_default=true AND is_active=true LIMIT 1`,
      [companyId],
    );
    if (!row.rows.length) {
      return reply.send({ ok: true, data: null });
    }
    return reply.send({ ok: true, data: row.rows[0] });
  });

  // ── C. Preview rolls ────────────────────────────────────────────────────
  app.post('/rolls/preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const schema = z.object({
      rollIds: z.array(z.string().uuid()).min(1, 'rollIds مطلوب').max(1000, 'الحد الأقصى 1000 ثوب'),
      templateId: z.string().uuid().optional(),
      /** إعادة طباعة من المستند الأصلي: لا فلتر حالة (التوب قد يكون مباعاً/مرتجعاً)؛ نفس الباركود ولا حركة. */
      reprint: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.errors[0]?.message ?? ArabicErrors.validation, 'VALIDATION');
    }
    const { rollIds, templateId, reprint } = parsed.data;
    const pool = getPool();

    let template = null;
    if (templateId) {
      const tr = await pool.query('SELECT * FROM label_templates WHERE id=$1 AND company_id=$2', [templateId, companyId]);
      if (tr.rows.length) template = tr.rows[0];
    }
    if (!template) {
      const tr = await pool.query(
        'SELECT * FROM label_templates WHERE company_id=$1 AND is_default=true AND is_active=true LIMIT 1',
        [companyId],
      );
      if (tr.rows.length) template = tr.rows[0];
    }

    const rows = await pool.query<RollLabelRow>(
      `${ROLL_LABEL_SELECT} WHERE fr.id = ANY($1) AND fr.company_id=$2
         ${reprint ? '' : "AND fr.status IN ('AVAILABLE', 'RESERVED') AND fr.length_m > 0"}
         ORDER BY fr.created_at ASC`,
      [rollIds, companyId],
    );
    return reply.send({ ok: true, data: rows.rows.map(toDto), template });
  });

  // ── TASK 009 (بشير): معاينة لصاقتَي القص — التوب المتبقي + القطعة المقصوصة ──
  // تتجاوز فلتر "AVAILABLE" لأن القطعة المقصوصة بحالة SOLD؛ تُعيد نفس بنية
  // لصاقة التوب العادية (ROLL_LABEL_SELECT/toDto) لتُطبع بنفس المحرك الحالي.
  app.post('/rolls/preview-cut', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const schema = z.object({
      originalRollId: z.string().uuid(),
      cutPieceRollId: z.string().uuid(),
      templateId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.errors[0]?.message ?? ArabicErrors.validation, 'VALIDATION');
    }
    const { originalRollId, cutPieceRollId, templateId } = parsed.data;
    const pool = getPool();

    let template = null;
    if (templateId) {
      const tr = await pool.query('SELECT * FROM label_templates WHERE id=$1 AND company_id=$2', [templateId, companyId]);
      if (tr.rows.length) template = tr.rows[0];
    }
    if (!template) {
      const tr = await pool.query(
        'SELECT * FROM label_templates WHERE company_id=$1 AND is_default=true AND is_active=true LIMIT 1',
        [companyId],
      );
      if (tr.rows.length) template = tr.rows[0];
    }

    const rows = await pool.query<RollLabelRow>(
      `${ROLL_LABEL_SELECT} WHERE fr.id = ANY($1) AND fr.company_id=$2`,
      [[originalRollId, cutPieceRollId], companyId],
    );
    // القطعة المقصوصة طولها 0 بجدول الأتواب أثناء كونها SOLD؛ إن أُرجعت للمخزون (length_m > 0) يُطبع طولها الحالي الفعلي.
    const cutLen = await pool.query<{ cut_length_m: string }>(
      `SELECT cut_length_m::text AS cut_length_m FROM fabric_roll_cuts
        WHERE company_id=$1 AND cut_piece_roll_id=$2 AND original_roll_id=$3`,
      [companyId, cutPieceRollId, originalRollId],
    );
    if (cutLen.rows.length) {
      for (const r of rows.rows) {
        if (r.id === cutPieceRollId && Number(r.length_m) <= 1e-4) {
          r.length_m = cutLen.rows[0].cut_length_m;
        }
      }
    }
    const byId = new Map(rows.rows.map((r) => [r.id, toDto(r)]));
    // الترتيب الثابت: القطعة المقصوصة (المباعة) أولاً ثم التوب المتبقي.
    const ordered = [cutPieceRollId, originalRollId]
      .map((id) => byId.get(id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return reply.send({ ok: true, data: ordered, template });
  });

  // ── D. Preview by import batch ──────────────────────────────────────────
  app.post('/rolls/preview-by-batch', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const schema = z.object({
      batchId: z.string().uuid(),
      templateId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const { batchId, templateId } = parsed.data;
    const pool = getPool();

    const batchCheck = await pool.query(
      'SELECT id FROM purchase_import_batches WHERE id=$1 AND company_id=$2',
      [batchId, companyId],
    );
    if (!batchCheck.rows.length) return sendError(reply, 404, 'الدفعة غير موجودة', 'NOT_FOUND');

    let template = null;
    if (templateId) {
      const tr = await pool.query('SELECT * FROM label_templates WHERE id=$1 AND company_id=$2', [templateId, companyId]);
      if (tr.rows.length) template = tr.rows[0];
    }
    if (!template) {
      const tr = await pool.query(
        'SELECT * FROM label_templates WHERE company_id=$1 AND is_default=true AND is_active=true LIMIT 1',
        [companyId],
      );
      if (tr.rows.length) template = tr.rows[0];
    }

    // Find rolls via import_rows.created_roll_id for this batch
    const rollIdsRes = await pool.query<{ created_roll_id: string }>(
      `SELECT DISTINCT created_roll_id FROM purchase_import_rows
       WHERE batch_id=$1 AND company_id=$2 AND created_roll_id IS NOT NULL`,
      [batchId, companyId],
    );
    const rollIds = rollIdsRes.rows.map(r => r.created_roll_id);
    if (rollIds.length === 0) {
      return reply.send({ ok: true, data: [], template, note: 'لا توجد أتواب مستوردة في هذه الدفعة' });
    }

    const rows = await pool.query<RollLabelRow>(
      `${ROLL_LABEL_SELECT} WHERE fr.id = ANY($1) AND fr.company_id=$2
         AND fr.status IN ('AVAILABLE', 'RESERVED') AND fr.length_m > 0
         ORDER BY fr.created_at ASC`,
      [rollIds, companyId],
    );
    return reply.send({ ok: true, data: rows.rows.map(toDto), template });
  });

  // ── E. Create print job ─────────────────────────────────────────────────
  app.post('/print-jobs', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const schema = z.object({
      rollIds: z.array(z.string().uuid()).min(1).max(1000),
      templateId: z.string().uuid().optional(),
      sourceType: z.enum(['ROLL_SELECTION', 'IMPORT_BATCH', 'SINGLE_ROLL']).optional(),
      sourceId: z.string().uuid().optional(),
      printerName: z.string().optional(),
      pageSize: z.string().optional(),
      notes: z.string().optional(),
      copies: z.number().int().min(1).max(10).optional().default(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.errors[0]?.message ?? ArabicErrors.validation, 'VALIDATION');
    }
    const { rollIds, templateId, sourceType, sourceId, printerName, pageSize, notes, copies } = parsed.data;
    const pool = getPool();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const jobRow = await client.query(
        `INSERT INTO print_jobs
           (company_id, job_type, status, template_id, source_type, source_id,
            roll_count, printer_name, page_size, notes, created_by_user_id)
         VALUES ($1,'ROLL_LABELS','CREATED',$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [companyId, templateId ?? null, sourceType ?? null, sourceId ?? null,
         rollIds.length, printerName ?? null, pageSize ?? null, notes ?? null, userId],
      );
      const job = jobRow.rows[0];

      // Log BEFORE upserting printed_labels so first-time prints are recorded with is_reprint = false,
      // and subsequent prints are recorded with is_reprint = true.
      const lg = await logPrintRequest(client, companyId, userId, {
        batchId: randomUUID(),
        items: rollIds.map((rollId) => ({ rollId, copies })),
        source: 'STICKER_SCREEN',
        contextType: sourceType ?? null,
        contextId: sourceId && /^[0-9a-f-]{36}$/i.test(sourceId) ? sourceId : null,
        templateId: templateId ?? null,
        printerName: printerName ?? null,
        jobId: job.id,
      });
      await client.query('UPDATE sticker_print_events SET job_id=$2 WHERE company_id=$1 AND batch_id=$3', [companyId, job.id, lg.batchId]);

      // Upsert printed_labels per roll (read-only on fabric_rolls: never modifies roll qty/barcode/status)
      for (const rollId of rollIds) {
        const rollCheck = await client.query<{ barcode: string }>(
          'SELECT barcode FROM fabric_rolls WHERE id=$1 AND company_id=$2',
          [rollId, companyId],
        );
        if (!rollCheck.rows.length) continue;
        const { barcode } = rollCheck.rows[0];

        const existing = await client.query(
          'SELECT id, print_count FROM printed_labels WHERE roll_id=$1 AND company_id=$2 LIMIT 1',
          [rollId, companyId],
        );
        if (existing.rows.length) {
          await client.query(
            `UPDATE printed_labels SET print_count=print_count+1, last_printed_at=now(),
             printed_by_user_id=$1, print_job_id=$2 WHERE id=$3 AND company_id=$4`,
            [userId, job.id, existing.rows[0].id, companyId],
          );
        } else {
          await client.query(
            `INSERT INTO printed_labels (company_id, print_job_id, roll_id, barcode, print_count, printed_by_user_id)
             VALUES ($1,$2,$3,$4,1,$5)`,
            [companyId, job.id, rollId, barcode, userId],
          );
        }
      }

      await client.query('COMMIT');
      return reply.status(201).send({
        ok: true,
        data: { jobId: job.id, rollCount: rollIds.length, copies, totalLabels: rollIds.length * copies },
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ── E2. Record custom label print job (no rolls, independent job_type) ──
  app.post('/custom-print-jobs', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const schema = z.object({
      copies: z.number().int().min(1).max(99).optional().default(1),
      pageSize: z.string().trim().max(60).optional(),
      printerName: z.string().trim().max(120).optional(),
      status: z.enum(['CREATED', 'PRINTED', 'FAILED']).optional().default('PRINTED'),
      errorMessage: z.string().trim().max(500).nullable().optional(),
      notes: z.string().trim().max(500).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.errors[0]?.message ?? ArabicErrors.validation, 'VALIDATION');
    }
    const { copies, pageSize, printerName, status, errorMessage, notes } = parsed.data;
    const printedCount = status === 'PRINTED' ? copies : 0;
    const failedCount = status === 'FAILED' ? copies : 0;
    const pool = getPool();

    const row = await pool.query(
      `INSERT INTO print_jobs
         (company_id, job_type, status, template_id, source_type, source_id,
          roll_count, printed_count, failed_count, printer_name, page_size,
          notes, created_by_user_id, printed_at, error_message)
       VALUES ($1,'CUSTOM_LABEL',$2,NULL,NULL,NULL,0,$3,$4,$5,$6,$7,$8,
               CASE WHEN $2='PRINTED' THEN now() ELSE NULL END,$9)
       RETURNING id, job_type, status, roll_count, printed_count, failed_count, page_size, printer_name, created_at, printed_at, error_message`,
      [
        companyId,
        status,
        printedCount,
        failedCount,
        printerName ?? null,
        pageSize ?? null,
        notes ?? null,
        userId,
        errorMessage ?? null,
      ],
    );
    const job = row.rows[0];
    return reply.status(201).send({
      ok: true,
      data: { jobId: job.id, jobType: job.job_type, status: job.status, copies },
    });
  });

  // ── F. Update print job status ──────────────────────────────────────────
  app.patch('/print-jobs/:id/status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const schema = z.object({
      status: z.enum(['PREVIEWED', 'PRINTED', 'FAILED', 'CANCELLED']),
      errorMessage: z.string().optional(),
      copies: z.number().int().min(1).max(99).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { status, errorMessage, copies } = parsed.data;
    const pool = getPool();

    const check = await pool.query('SELECT id FROM print_jobs WHERE id=$1 AND company_id=$2', [id, companyId]);
    if (!check.rows.length) return sendError(reply, 404, 'مهمة الطباعة غير موجودة', 'NOT_FOUND');

    await pool.query(
      `UPDATE print_jobs SET status=$1, error_message=$2,
       printed_at=CASE WHEN $1='PRINTED' THEN now() ELSE printed_at END,
       printed_count=CASE
         WHEN $1='PRINTED' AND job_type <> 'CUSTOM_LABEL' THEN roll_count
         WHEN $1='PRINTED' AND job_type = 'CUSTOM_LABEL' AND $5::int IS NOT NULL THEN $5::int
         ELSE printed_count
       END,
       failed_count=CASE
         WHEN $1='FAILED' AND job_type = 'CUSTOM_LABEL' AND $5::int IS NOT NULL THEN $5::int
         ELSE failed_count
       END
       WHERE id=$3 AND company_id=$4`,
      [status, errorMessage ?? null, id, companyId, copies ?? null],
    );
    if (status === 'PRINTED' || status === 'FAILED') await pool.query(`UPDATE sticker_print_events SET status=$3, result_at=now(), error=$4 WHERE company_id=$1 AND job_id=$2 AND status IN ('REQUESTED','SENT')`, [companyId, id, status === 'PRINTED' ? 'CONFIRMED' : 'FAILED', errorMessage ?? null]);
    return reply.send({ ok: true });
  });

  // ── G. List print jobs ──────────────────────────────────────────────────
  app.get('/print-jobs', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;
    const pool = getPool();

    const [rows, cnt] = await Promise.all([
      pool.query(
        `SELECT pj.*, lt.name AS template_name, lt.width_mm, lt.height_mm,
                COALESCE(NULLIF(btrim(u.full_name), ''), u.username) AS created_by_name,
                COALESCE(
                  (SELECT MAX(spe.copies) FROM sticker_print_events spe WHERE spe.company_id = pj.company_id AND spe.job_id = pj.id),
                  CASE
                    WHEN pj.job_type = 'CUSTOM_LABEL' AND pj.status = 'CREATED' THEN NULL
                    WHEN pj.job_type = 'CUSTOM_LABEL' THEN GREATEST(pj.printed_count, pj.failed_count, 1)
                    ELSE 1
                  END
                )::int AS copies_per_label
         FROM print_jobs pj
         LEFT JOIN label_templates lt ON lt.id = pj.template_id
         LEFT JOIN users u ON u.id = pj.created_by_user_id
         WHERE pj.company_id=$1
         ORDER BY pj.created_at DESC
         LIMIT $2 OFFSET $3`,
        [companyId, pageSize, offset],
      ),
      pool.query('SELECT COUNT(*)::int AS total FROM print_jobs WHERE company_id=$1', [companyId]),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: cnt.rows[0].total, page, pageSize });
  });

  // ── H. Get print job ────────────────────────────────────────────────────
  app.get('/print-jobs/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();

    const row = await pool.query(
      `SELECT pj.*, lt.name AS template_name, lt.width_mm, lt.height_mm
       FROM print_jobs pj
       LEFT JOIN label_templates lt ON lt.id = pj.template_id
       WHERE pj.id=$1 AND pj.company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'مهمة الطباعة غير موجودة', 'NOT_FOUND');

    // Also fetch printed label records
    const labels = await pool.query(
      `SELECT pl.*, fr.barcode AS roll_barcode, fi.name AS item_name
       FROM printed_labels pl
       LEFT JOIN fabric_rolls fr ON fr.id = pl.roll_id
       LEFT JOIN fabric_items fi ON fi.id = fr.item_id
       WHERE pl.print_job_id=$1 ORDER BY pl.last_printed_at ASC`,
      [id],
    );
    return reply.send({ ok: true, data: { ...row.rows[0], labels: labels.rows } });
  });

  // ── سجل الطباعة الموحّد (كل مسارات الستيكرات: فردي/جماعي/بعد الحفظ/القص/الفحص/الإرسالية) ──
  const logBody = z.object({
    batchId: z.string().uuid(),
    items: z.array(z.object({ rollId: z.string().uuid().nullable().optional(), barcode: z.string().max(60).nullable().optional(), draftId: z.string().uuid().nullable().optional(), copies: z.number().int().min(1).max(99).optional(), snapshot: z.record(z.any()).optional() })).min(1).max(2000),
    source: z.string().max(40).optional(), contextType: z.string().max(40).nullable().optional(), contextId: z.string().uuid().nullable().optional(), contextNo: z.string().max(80).nullable().optional(),
    templateId: z.string().uuid().nullable().optional(), printerName: z.string().max(120).nullable().optional(), jobId: z.string().uuid().nullable().optional(),
  });
  app.post('/print/log', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = logBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const r = await logPrintRequest(getPool(), req.user!.companyId, req.user!.sub, p.data);
    return reply.status(201).send({ ok: true, data: r });
  });
  app.post('/print/log/:batchId/result', { preHandler: authenticateRequest }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const p = z.object({ status: z.enum(['SENT', 'FAILED', 'CONFIRMED']), error: z.string().max(500).nullable().optional() }).safeParse(req.body);
    if (!p.success || !/^[0-9a-f-]{36}$/i.test(batchId)) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: { updated: await setPrintResult(getPool(), req.user!.companyId, batchId, p.data.status, p.data.error) } });
  });
  const listLog = (exportAll: boolean) => async (req: any, reply: any) => {
    const q = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(q.page) || 1); const pageSize = exportAll ? 20000 : Math.min(200, Math.max(1, parseInt(q.pageSize) || 50));
    const conds = ['e.company_id=$1']; const params: unknown[] = [req.user!.companyId];
    const add = (sql: string, v: unknown) => { params.push(v); conds.push(sql.replaceAll('?', '$' + params.length)); };
    const uuid = /^[0-9a-f-]{36}$/i;
    if (q.barcode?.trim()) add('e.barcode ILIKE ?', '%' + q.barcode.trim() + '%');
    if (q.rollId && uuid.test(q.rollId)) add('e.roll_id=?', q.rollId);
    if (q.userId && uuid.test(q.userId)) add('e.printed_by_user_id=?', q.userId);
    if (q.warehouseId && uuid.test(q.warehouseId)) add('e.warehouse_id=?', q.warehouseId);
    if (q.user?.trim()) add('COALESCE(u.full_name,u.username) ILIKE ?', '%' + q.user.trim() + '%');
    if (q.source?.trim()) add('e.source=?', q.source.trim());
    if (q.status?.trim()) add('e.status=?', q.status.trim());
    if (q.material?.trim()) add("(e.snapshot->>'item_name' ILIKE ? OR e.snapshot->>'internal_code' ILIKE ?)", '%' + q.material.trim() + '%');
    if (q.from) add('e.requested_at >= ?::date', q.from);
    if (q.to) add('e.requested_at < (?::date + 1)', q.to);
    if (q.reprint === '1') conds.push('e.is_reprint'); else if (q.reprint === '0') conds.push('NOT e.is_reprint');
    const where = conds.join(' AND ');
    const rows = await getPool().query(
      `SELECT e.id, e.batch_id, e.roll_id, e.barcode, e.requested_at, e.result_at, e.status, e.copies, e.is_reprint, e.source, e.context_type, e.context_id, e.context_no, e.printer_name, e.error, e.snapshot, e.draft_id, e.warehouse_id,
              COALESCE(w.name, e.snapshot->>'warehouse_name') AS warehouse_name, COALESCE(u.full_name,u.username) AS printed_by
         FROM sticker_print_events e LEFT JOIN users u ON u.id=e.printed_by_user_id LEFT JOIN warehouses w ON w.id=e.warehouse_id
        WHERE ${where} ORDER BY e.requested_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params);
    const total = await getPool().query(`SELECT count(*)::int n FROM sticker_print_events e LEFT JOIN users u ON u.id=e.printed_by_user_id WHERE ${where}`, params);
    return reply.send({ ok: true, data: rows.rows, total: total.rows[0].n, page, pageSize });
  };
  app.get('/print-log', { preHandler: authenticateRequest }, listLog(false));
  app.get('/print-log/export', { preHandler: authenticateRequest }, listLog(true));
};
