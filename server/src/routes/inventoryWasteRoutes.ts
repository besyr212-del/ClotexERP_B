import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canApprove } from '../middleware/auth.js';
import { invoiceBodyScopeGuard } from '../middleware/warehouseScopeGuard.js';
import { getSupervisorId } from '../services/editRequestService.js';
import { sendMessage } from '../services/chatService.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { calcWeight, type RollStatus } from '../utils/rollHelpers.js';
import { todayYmd } from '../utils/businessDate.js';
import { postInventoryWasteToGl, reverseInventoryWasteGl } from '../services/glPostingService.js';
import { rollRestoreBlock } from '../services/rollRestoreGuard.js';

const wasteTypeSchema = z.enum([
  'DAMAGE',
  'SHORTAGE',
  'CUTTING_WASTE',
  'QUALITY_REJECT',
  'LOST',
  'OTHER',
]);

const lineSchema = z.object({
  fabricRollId: z.string().uuid(),
  quantity: z.coerce.number().positive().default(1),
  barcode: z.string().optional().nullable(),
  wasteLengthM: z.coerce.number().positive().optional().nullable(),
  wasteWeightKg: z.coerce.number().nonnegative().optional().nullable(),
  notes: z.string().optional().nullable(),
});

const createBody = z.object({
  wasteType: wasteTypeSchema.default('DAMAGE'),
  warehouseId: z.string().uuid().optional().nullable(),
  locationId: z.string().uuid().optional().nullable(),
  wasteDate: z.string().optional(),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  lines: z.array(lineSchema).min(1, 'يجب إضافة ثوب واحد على الأقل'),
});

const updateBody = createBody;

export const inventoryWasteRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const status = q.status?.trim();
    const wasteType = q.wasteType?.trim();
    const warehouseId = q.warehouseId?.trim();
    const dateFrom = q.dateFrom?.trim();
    const dateTo = q.dateTo?.trim();
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['w.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;
    if (req.user!.warehouseIds) { conditions.push(`w.warehouse_id = ANY($${p}::uuid[])`); params.push(req.user!.warehouseIds); p++; }

    if (search) {
      conditions.push(`(w.waste_no ILIKE $${p} OR w.reason ILIKE $${p} OR w.notes ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (status && ['DRAFT', 'CONFIRMED', 'CANCELLED'].includes(status)) {
      conditions.push(`w.status = $${p}`);
      params.push(status);
      p++;
    }
    if (wasteType && wasteTypeSchema.safeParse(wasteType).success) {
      conditions.push(`w.waste_type = $${p}`);
      params.push(wasteType);
      p++;
    }
    if (warehouseId) {
      conditions.push(`w.warehouse_id = $${p}`);
      params.push(warehouseId);
      p++;
    }
    if (dateFrom) {
      conditions.push(`w.waste_date >= $${p}::date`);
      params.push(dateFrom);
      p++;
    }
    if (dateTo) {
      conditions.push(`w.waste_date <= $${p}::date`);
      params.push(dateTo);
      p++;
    }

    const where = conditions.join(' AND ');
    const pool = getPool();

    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT w.*,
                wh.name AS warehouse_name,
                (SELECT COUNT(*)::int FROM inventory_waste_lines l WHERE l.waste_id = w.id AND l.company_id = w.company_id) AS line_count
         FROM inventory_waste_records w
         LEFT JOIN warehouses wh ON wh.id = w.warehouse_id AND wh.company_id = w.company_id
         WHERE ${where}
         ORDER BY w.waste_date DESC, w.created_at DESC
         LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM inventory_waste_records w WHERE ${where}`, params),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: countRow.rows[0].total, page, pageSize });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();

    const head = await pool.query(
      `SELECT w.*, wh.name AS warehouse_name
       FROM inventory_waste_records w
       LEFT JOIN warehouses wh ON wh.id = w.warehouse_id AND wh.company_id = w.company_id
       WHERE w.id = $1 AND w.company_id = $2`,
      [id, companyId],
    );
    if (!head.rows.length) return sendError(reply, 404, 'سجل التوالف غير موجود', 'NOT_FOUND');

    const lines = await pool.query(
      `SELECT l.id, l.company_id, l.waste_id, l.fabric_roll_id, l.barcode AS line_barcode, l.quantity,
              l.waste_length_m, l.waste_weight_kg, l.notes,
              fr.roll_no, fr.barcode AS roll_barcode, fr.length_m, fr.status AS roll_status,
              fi.name AS item_name
       FROM inventory_waste_lines l
       JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id AND fr.company_id = l.company_id
       JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
       WHERE l.waste_id = $1 AND l.company_id = $2
       ORDER BY l.id ASC`,
      [id, companyId],
    );

    return reply.send({ ok: true, data: { ...head.rows[0], lines: lines.rows } });
  });

  app.post('/', { preHandler: [authenticateRequest, invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();

    if (d.warehouseId) {
      const wh = await pool.query('SELECT id FROM warehouses WHERE id=$1 AND company_id=$2', [
        d.warehouseId,
        companyId,
      ]);
      if (!wh.rows.length) return sendError(reply, 404, 'المستودع غير موجود', 'NOT_FOUND');
    }

    if (d.locationId && d.warehouseId) {
      const loc = await pool.query(
        'SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3',
        [d.locationId, d.warehouseId, companyId],
      );
      if (!loc.rows.length) return sendError(reply, 400, 'الموقع غير صالح لهذا المستودع', 'VALIDATION');
    }

    const wasteNo = generateDocumentNo('WST');
    const wasteDate = d.wasteDate ? d.wasteDate.slice(0, 10) : todayYmd();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const ins = await client.query(
        `INSERT INTO inventory_waste_records
           (company_id, waste_no, waste_date, waste_type, warehouse_id, location_id,
            status, reason, notes, created_by_user_id)
         VALUES ($1,$2,$3::date,$4,$5,$6,'DRAFT',$7,$8,$9)
         RETURNING *`,
        [
          companyId,
          wasteNo,
          wasteDate,
          d.wasteType,
          d.warehouseId ?? null,
          d.locationId ?? null,
          d.reason ?? null,
          d.notes ?? null,
          userId,
        ],
      );

      const waste = ins.rows[0];
      // مسودة من غير المعتمِد: تصل المسؤول رسالة دردشة مرتبطة بالعملية (الاعتماد من الجرس/صفحة الإهلاك).
      if (!canApprove(req.user, 'inventory.waste')) {
        const supervisorId = await getSupervisorId(client, companyId, userId);
        if (supervisorId) {
          await sendMessage(client, companyId, userId, supervisorId, `🔔 إهلاك مادي ${wasteNo} بانتظار اعتمادك — افتح: /inventory/depreciation`);
        }
      }

      for (const line of d.lines) {
        if (line.quantity !== 1) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'في هذا الإصدار يُسجّل ثوب واحد لكل سطر (الكمية = 1)', 'VALIDATION');
        }
        const roll = await client.query<{ id: string; barcode: string; status: RollStatus; length_m: string }>(
          'SELECT id, barcode, status, length_m FROM fabric_rolls WHERE id=$1 AND company_id=$2',
          [line.fabricRollId, companyId],
        );
        if (!roll.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, 'ثوب غير موجود في السطر', 'NOT_FOUND');
        }
        const rr = roll.rows[0];
        if (rr.status !== 'AVAILABLE') {
          await client.query('ROLLBACK');
          return sendError(reply, 409, `لا يمكن تسجيل إهلاك للثوب ${rr.barcode} لأن حالته ${rr.status} (يجب أن يكون AVAILABLE)`, 'INVALID_STATUS');
        }
        const rLen = parseFloat(rr.length_m);
        if (line.wasteLengthM != null && (line.wasteLengthM <= 0 || line.wasteLengthM > rLen + 0.0005)) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, `كمية الإهلاك (${line.wasteLengthM} م) يجب أن تكون أكبر من صفر ولا تتجاوز الطول المتاح (${rLen} م) للثوب ${rr.barcode}`, 'VALIDATION');
        }
        const resv = await client.query(
          'SELECT 1 FROM inventory_roll_reservations WHERE company_id=$1 AND roll_id=$2 AND released_at IS NULL LIMIT 1',
          [companyId, line.fabricRollId],
        );
        if (resv.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 409, `لا يمكن تسجيل إهلاك للثوب ${rr.barcode} لأنه محجوز حالياً`, 'ROLL_RESERVED');
        }

        await client.query(
          `INSERT INTO inventory_waste_lines
             (company_id, waste_id, fabric_roll_id, barcode, quantity,
              waste_length_m, waste_weight_kg, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            companyId,
            waste.id,
            line.fabricRollId,
            line.barcode ?? null,
            line.quantity,
            line.wasteLengthM ?? null,
            line.wasteWeightKg ?? null,
            line.notes ?? null,
          ],
        );
      }

      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: waste });
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'تعارض في أرقام السجلات أو تكرار ثوب', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: [authenticateRequest, invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = updateBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();

    const cur = await pool.query<{ status: string }>(
      'SELECT status FROM inventory_waste_records WHERE id=$1 AND company_id=$2',
      [id, companyId],
    );
    if (!cur.rows.length) return sendError(reply, 404, 'سجل التوالف غير موجود', 'NOT_FOUND');
    if (cur.rows[0].status !== 'DRAFT') return sendError(reply, 400, 'لا يمكن التعديل إلا في حالة مسودة', 'INVALID_STATE');

    if (d.warehouseId) {
      const wh = await pool.query('SELECT id FROM warehouses WHERE id=$1 AND company_id=$2', [
        d.warehouseId,
        companyId,
      ]);
      if (!wh.rows.length) return sendError(reply, 404, 'المستودع غير موجود', 'NOT_FOUND');
    }

    if (d.locationId && d.warehouseId) {
      const loc = await pool.query(
        'SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3',
        [d.locationId, d.warehouseId, companyId],
      );
      if (!loc.rows.length) return sendError(reply, 400, 'الموقع غير صالح لهذا المستودع', 'VALIDATION');
    }

    const wasteDate = d.wasteDate ? d.wasteDate.slice(0, 10) : todayYmd();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE inventory_waste_records SET
           waste_date = $3::date,
           waste_type = $4,
           warehouse_id = $5,
           location_id = $6,
           reason = $7,
           notes = $8,
           updated_at = now()
         WHERE id = $1 AND company_id = $2`,
        [
          id,
          companyId,
          wasteDate,
          d.wasteType,
          d.warehouseId ?? null,
          d.locationId ?? null,
          d.reason ?? null,
          d.notes ?? null,
        ],
      );

      await client.query('DELETE FROM inventory_waste_lines WHERE waste_id=$1 AND company_id=$2', [id, companyId]);

      for (const line of d.lines) {
        if (line.quantity !== 1) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'في هذا الإصدار يُسجّل ثوب واحد لكل سطر (الكمية = 1)', 'VALIDATION');
        }
        const roll = await client.query(
          'SELECT id FROM fabric_rolls WHERE id=$1 AND company_id=$2',
          [line.fabricRollId, companyId],
        );
        if (!roll.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, 'ثوب غير موجود في السطر', 'NOT_FOUND');
        }

        await client.query(
          `INSERT INTO inventory_waste_lines
             (company_id, waste_id, fabric_roll_id, barcode, quantity,
              waste_length_m, waste_weight_kg, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            companyId,
            id,
            line.fabricRollId,
            line.barcode ?? null,
            line.quantity,
            line.wasteLengthM ?? null,
            line.wasteWeightKg ?? null,
            line.notes ?? null,
          ],
        );
      }

      await client.query('COMMIT');
      const row = await pool.query(
        `SELECT w.*, wh.name AS warehouse_name
         FROM inventory_waste_records w
         LEFT JOIN warehouses wh ON wh.id = w.warehouse_id AND wh.company_id = w.company_id
         WHERE w.id=$1 AND w.company_id=$2`,
        [id, companyId],
      );
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'تعارض أو تكرار ثوب في السجل', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/:id/confirm', { preHandler: authenticateRequest }, async (req, reply) => {
    // الإهلاك المادي يخصم من المخزون: يُحفظ مسودة لدى أي مستخدم، ولا يُعتمد إلا من الطرف المناسب (مدير/محاسب أو من مُنح «اعتماد»).
    if (!canApprove(req.user, 'inventory.waste')) {
      return sendError(reply, 403, 'اعتماد الإهلاك المادي من صلاحية المدير أو المحاسب — يبقى مسودة حتى يعتمده', 'APPROVAL_REQUIRED');
    }
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const head = await client.query(
        `SELECT * FROM inventory_waste_records WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!head.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'سجل التوالف غير موجود', 'NOT_FOUND');
      }
      const w = head.rows[0] as {
        status: string;
        warehouse_id: string | null;
        location_id: string | null;
        waste_no: string;
      };

      if (w.status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'السجل ليس في حالة مسودة', 'INVALID_STATE');
      }

      const lines = await client.query(
        `SELECT * FROM inventory_waste_lines WHERE waste_id=$1 AND company_id=$2 ORDER BY fabric_roll_id ASC`,
        [id, companyId],
      );
      if (!lines.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا توجد أثواب في السجل', 'VALIDATION');
      }

      // قفل الأتواب بترتيب ثابت لمنع الـ deadlocks (N-0250: P0-03 / QA17-01 & QA17-03).
      const rollIds = Array.from(new Set(lines.rows.map((ln) => String(ln.fabric_roll_id)))).sort();
      const lockedRolls = await client.query<{
        id: string;
        barcode: string;
        warehouse_id: string;
        location_id: string | null;
        status: RollStatus;
        length_m: string;
        width_cm: string | null;
        gsm: string | null;
        actual_weight_kg: string | null;
        calculated_weight_kg: string | null;
        unit_cost: string | null;
        currency_code: string | null;
        entry_basis: string | null;
      }>(
        `SELECT id, barcode, warehouse_id, location_id, status, length_m, width_cm, gsm, actual_weight_kg, calculated_weight_kg, unit_cost, currency_code, entry_basis
         FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
        [companyId, rollIds],
      );
      const rollMap = new Map(lockedRolls.rows.map((r) => [String(r.id), r]));
      const wasteByCcy = new Map<string, number>();
      const compCcyRow = await client.query<{ c: string | null }>('SELECT COALESCE(default_currency_code, base_currency_code) AS c FROM companies WHERE id=$1', [companyId]);
      const defaultCcy = (compCcyRow.rows[0]?.c || 'USD').toUpperCase();

      for (const ln of lines.rows) {
        const cur = rollMap.get(String(ln.fabric_roll_id));
        if (!cur) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, 'ثوب غير موجود', 'NOT_FOUND');
        }

        if (w.warehouse_id && cur.warehouse_id !== w.warehouse_id) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'ثوب لا يوجد في المستودع المحدد للتوالف', 'VALIDATION');
        }
        if (w.location_id && cur.location_id !== w.location_id) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'ثوب لا يطابق الموقع المحدد', 'VALIDATION');
        }

        if (cur.status !== 'AVAILABLE') {
          await client.query('ROLLBACK');
          return sendError(reply, 409, `لا يمكن اعتماد إهلاك للثوب ${cur.barcode} لأن حالته ${cur.status} (يجب أن يكون AVAILABLE وغير تالف أو مباع أو محجوز)`, 'INVALID_STATUS');
        }
        const activeRes = await client.query(
          'SELECT 1 FROM inventory_roll_reservations WHERE company_id=$1 AND roll_id=$2 AND released_at IS NULL LIMIT 1',
          [companyId, cur.id],
        );
        if (activeRes.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 409, `لا يمكن اعتماد إهلاك للثوب ${cur.barcode} لأنه محجوز حالياً`, 'ROLL_RESERVED');
        }

        const len = parseFloat(cur.length_m);
        const wasteLen =
          ln.waste_length_m != null ? parseFloat(String(ln.waste_length_m)) : null;
        if (wasteLen != null && (wasteLen <= 0 || wasteLen > len + 0.0005)) {
          await client.query('ROLLBACK');
          return sendError(
            reply,
            400,
            `كمية الإهلاك (${wasteLen} م) غير صالحة أو تتجاوز الطول المتاح (${len} م) للثوب ${cur.barcode}`,
            'VALIDATION',
          );
        }
        const fullWaste = wasteLen == null || Math.abs(wasteLen - len) <= 0.0005;

        const notesAr = 'توالف / إهلاك مادة';

        if (fullWaste) {
          const curActW = cur.actual_weight_kg != null ? parseFloat(cur.actual_weight_kg) : null;
          const curCalcW = cur.calculated_weight_kg != null ? parseFloat(cur.calculated_weight_kg) : null;
          const wDeltaForMov = curActW != null && curActW > 0
            ? -curActW
            : (curCalcW != null && curCalcW > 0 ? -curCalcW : null);

          await client.query(
            `UPDATE fabric_rolls SET
               status = 'DAMAGED',
               length_m = 0,
               calculated_weight_kg = 0,
               actual_weight_kg = CASE WHEN actual_weight_kg IS NOT NULL THEN 0 ELSE NULL END,
               updated_at = now()
             WHERE id=$1 AND company_id=$2`,
            [cur.id, companyId],
          );

          await client.query(
            `INSERT INTO inventory_movements
               (company_id, roll_id, movement_type,
                from_warehouse_id, to_warehouse_id,
                old_status, new_status,
                length_delta_m, weight_delta_kg,
                reference_type, reference_id, reference_no,
                notes, created_by_user_id)
             VALUES ($1,$2,'DAMAGE',$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              companyId,
              cur.id,
              cur.warehouse_id,
              cur.status,
              'DAMAGED',
              len > 0 ? -len : 0,
              wDeltaForMov,
              'INVENTORY_WASTE',
              id,
              w.waste_no,
              notesAr,
              userId,
            ],
          );
        } else {
          const newLen = Math.max(0, len - wasteLen);
          const curActW = cur.actual_weight_kg != null ? parseFloat(cur.actual_weight_kg) : null;
          const curCalcW = cur.calculated_weight_kg != null ? parseFloat(cur.calculated_weight_kg) : null;
          const ratio = len > 0 ? Math.min(1, wasteLen / len) : 0;
          const actWDelta = curActW != null && curActW > 0 ? Math.round(curActW * ratio * 1000) / 1000 : null;
          const calcWt = calcWeight(
            newLen,
            cur.width_cm != null ? parseFloat(cur.width_cm) : null,
            cur.gsm != null ? parseFloat(cur.gsm) : null,
          );
          const calcWDelta = curCalcW != null && calcWt != null ? Math.round(Math.max(0, curCalcW - calcWt) * 1000) / 1000 : null;
          const wDeltaForMov = actWDelta != null ? -actWDelta : (calcWDelta != null ? -calcWDelta : null);
          const fullyDepleted = newLen <= 0;
          const nextActW = fullyDepleted
            ? (curActW != null ? 0 : null)
            : (curActW != null && actWDelta != null ? Math.max(0, Math.round((curActW - actWDelta) * 1000) / 1000) : curActW);

          await client.query(
            `UPDATE fabric_rolls SET
               length_m = $3,
               calculated_weight_kg = $4,
               actual_weight_kg = $6,
               status = CASE WHEN $5 THEN 'DAMAGED'::text ELSE status END,
               updated_at = now()
             WHERE id=$1 AND company_id=$2`,
            [cur.id, companyId, newLen, calcWt, fullyDepleted, nextActW],
          );

          const newStatus = newLen <= 0 ? 'DAMAGED' : cur.status;

          await client.query(
            `INSERT INTO inventory_movements
               (company_id, roll_id, movement_type,
                from_warehouse_id, to_warehouse_id,
                old_status, new_status,
                length_delta_m, weight_delta_kg,
                reference_type, reference_id, reference_no,
                notes, created_by_user_id)
             VALUES ($1,$2,'DAMAGE',$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              companyId,
              cur.id,
              cur.warehouse_id,
              cur.status,
              newStatus,
              -wasteLen,
              wDeltaForMov,
              'INVENTORY_WASTE',
              id,
              w.waste_no,
              notesAr,
              userId,
            ],
          );
        }

        const unitCost = cur.unit_cost != null ? Number(cur.unit_cost) : 0;
        if (unitCost > 0 && wasteLen != null && wasteLen > 0) {
          const ccy = (cur.currency_code || defaultCcy).toUpperCase();
          wasteByCcy.set(ccy, (wasteByCcy.get(ccy) ?? 0) + wasteLen * unitCost);
        }
      }

      if (wasteByCcy.size > 0) {
        const wDate = (w as { waste_date?: string | null }).waste_date || todayYmd();
        await postInventoryWasteToGl(client, {
          companyId,
          wasteId: id,
          wasteNo: String(w.waste_no),
          entryDate: String(wDate),
          amountsByCurrency: [...wasteByCcy.entries()].map(([currencyCode, amount]) => ({ currencyCode, amount })),
          userId,
        });
      }

      await client.query(
        `UPDATE inventory_waste_records SET status='CONFIRMED', confirmed_at=now(), updated_at=now()
         WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );

      await client.query('COMMIT');

      const row = await pool.query(
        `SELECT w.*, wh.name AS warehouse_name
         FROM inventory_waste_records w
         LEFT JOIN warehouses wh ON wh.id = w.warehouse_id AND wh.company_id = w.company_id
         WHERE w.id=$1`,
        [id],
      );
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/:id/cancel', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const cur = await client.query<{ status: string; waste_no: string; warehouse_id: string | null }>(
        'SELECT status, waste_no, warehouse_id FROM inventory_waste_records WHERE id=$1 AND company_id=$2 FOR UPDATE',
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'سجل التوالف غير موجود', 'NOT_FOUND');
      }
      const { status, waste_no: wasteNo, warehouse_id: recordWarehouseId } = cur.rows[0];
      if (status === 'CANCELLED') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'السجل ملغى مسبقاً', 'INVALID_STATE');
      }

      if (status === 'CONFIRMED') {
        const movements = await client.query<{
          roll_id: string;
          from_warehouse_id: string | null;
          old_status: string | null;
          new_status: string | null;
          length_delta_m: string | null;
          weight_delta_kg: string | null;
          created_at: Date;
        }>(
          `SELECT roll_id, from_warehouse_id, old_status, new_status, length_delta_m, weight_delta_kg, created_at
             FROM inventory_movements
            WHERE company_id=$1 AND reference_type='INVENTORY_WASTE' AND reference_id=$2 AND movement_type='DAMAGE'
            ORDER BY roll_id ASC, created_at ASC`,
          [companyId, id],
        );

        const wasteLines = await client.query<{ fabric_roll_id: string; waste_weight_kg: string | null }>(
          'SELECT fabric_roll_id, waste_weight_kg FROM inventory_waste_lines WHERE company_id=$1 AND waste_id=$2',
          [companyId, id],
        );
        const lineWeightMap = new Map(
          wasteLines.rows.map((l) => [String(l.fabric_roll_id), l.waste_weight_kg != null ? Number(l.waste_weight_kg) : 0]),
        );

        const rollIds = Array.from(new Set(movements.rows.map((m) => String(m.roll_id)))).sort();
        const lockedRolls = rollIds.length
          ? await client.query<{
              id: string;
              barcode: string;
              warehouse_id: string;
              length_m: string;
              status: string;
              width_cm: string | null;
              gsm: string | null;
              actual_weight_kg: string | null;
              inspection_hold_ref: string | null;
              has_defective_hold: boolean;
            }>(
              `SELECT fr.id, fr.barcode, fr.warehouse_id, fr.length_m, fr.status,
                      fr.width_cm, fr.gsm, fr.actual_weight_kg, fr.inspection_hold_ref,
                      EXISTS (
                        SELECT 1 FROM external_job_return_lines qh
                         WHERE qh.company_id = fr.company_id AND qh.result_roll_id = fr.id
                           AND qh.defective AND qh.resolution IS NULL
                      ) AS has_defective_hold
                 FROM fabric_rolls fr
                WHERE fr.company_id=$1 AND fr.id = ANY($2::uuid[])
                ORDER BY fr.id ASC
                FOR UPDATE`,
              [companyId, rollIds],
            )
          : { rows: [] };
        const rollMap = new Map(lockedRolls.rows.map((r) => [String(r.id), r]));

        for (const m of movements.rows) {
          const rr = rollMap.get(String(m.roll_id));
          if (!rr) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: أحد الأتواب غير موجود`, 'INVALID_STOCK');
          }
          const st = String(rr.status).toUpperCase();
          if (rr.inspection_hold_ref) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} محجوز للفحص (${rr.inspection_hold_ref})`, 'INVALID_STOCK');
          }
          if (rr.has_defective_hold) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} معلق بفحص الجودة`, 'INVALID_STOCK');
          }
          if (st === 'SOLD') {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} تم بيع المتبقي منه`, 'INVALID_STOCK');
          }

          const causedDamaged = String(m.new_status ?? '').toUpperCase() === 'DAMAGED' && st === 'DAMAGED' && Number(rr.length_m) <= 0.0005;
          const blocked = await rollRestoreBlock(
            client,
            companyId,
            m.roll_id,
            causedDamaged ? 'AVAILABLE' : rr.status,
            { type: 'INVENTORY_WASTE', id },
          );
          if (blocked) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} ${blocked}`, 'INVALID_STOCK');
          }

          const expectedWh = m.from_warehouse_id ?? recordWarehouseId;
          if (expectedWh && rr.warehouse_id !== expectedWh) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} نُقل إلى مستودع آخر`, 'INVALID_STOCK');
          }

          const activeStockRes = await client.query<{ reservation_no: string }>(
            `SELECT sr.reservation_no
               FROM stock_reservation_rolls srr
               JOIN stock_reservations sr ON sr.id = srr.reservation_id AND sr.company_id = srr.company_id
              WHERE srr.company_id = $1 AND srr.roll_id = $2
                AND srr.removed_at IS NULL AND srr.sold_at IS NULL
                AND sr.status NOT IN ('RETURNED', 'SOLD', 'CANCELLED')
              LIMIT 1`,
            [companyId, m.roll_id],
          );
          if (activeStockRes.rows.length) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} محجوز (${activeStockRes.rows[0].reservation_no})`, 'INVALID_STOCK');
          }

          const postWasteAction = await client.query<{ reason: string }>(
            `SELECT reason FROM (
               SELECT 'تم بيع جزء من المتبقي (' || si.invoice_no || ')' AS reason
                 FROM inventory_movements im
                 JOIN sales_invoices si ON si.company_id = im.company_id AND si.id = im.reference_id
                WHERE im.company_id = $1 AND im.roll_id = $2
                  AND im.reference_type = 'SALES_INVOICE' AND im.movement_type = 'SALE'
                  AND im.created_at > $3 AND si.document_status <> 'VOIDED'
               UNION ALL
               SELECT 'تم قص المتبقي (' || frc.cut_barcode || ')' AS reason
                 FROM fabric_roll_cuts frc
                WHERE frc.company_id = $1 AND frc.original_roll_id = $2
                  AND frc.pricing_status <> 'CANCELLED' AND frc.created_at >= $3
               UNION ALL
               SELECT 'تم تقطيع المتبقي (' || scd.dispatch_no || ')' AS reason
                 FROM stock_cut_lines scl
                 JOIN stock_cut_dispatches scd ON scd.company_id = scl.company_id AND scd.id = scl.dispatch_id
                WHERE scl.company_id = $1 AND scl.original_roll_id = $2
                  AND scd.status = 'CONFIRMED' AND scd.created_at >= $3
               UNION ALL
               SELECT 'مرتبط بمهمة تصنيع خارجي (' || ej.job_no || ')' AS reason
                 FROM external_job_lines ejl
                 JOIN external_jobs ej ON ej.company_id = ejl.company_id AND ej.id = ejl.job_id
                WHERE ejl.company_id = $1 AND ejl.roll_id = $2
                  AND ej.document_status <> 'VOIDED' AND ejl.line_status <> 'CANCELLED'
                  AND ejl.created_at >= $3
             ) sub
             LIMIT 1`,
            [companyId, m.roll_id, m.created_at],
          );
          if (postWasteAction.rows.length) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `لا يمكن إلغاء الإهلاك ${wasteNo}: التوب ${rr.barcode} ${postWasteAction.rows[0].reason}`, 'INVALID_STOCK');
          }
        }

        for (const m of movements.rows) {
          const rr = rollMap.get(String(m.roll_id))!;
          const restoreLen = m.length_delta_m != null ? Math.abs(Number(m.length_delta_m)) : 0;
          const movWt = m.weight_delta_kg != null ? Math.abs(Number(m.weight_delta_kg)) : 0;
          const restoreWt = movWt > 0 ? movWt : (lineWeightMap.get(String(m.roll_id)) ?? 0);
          const newLen = Number(rr.length_m) + restoreLen;
          const newStatus = m.old_status === 'AVAILABLE' ? 'AVAILABLE' : rr.status;
          const calcWt = calcWeight(
            newLen,
            rr.width_cm != null ? parseFloat(rr.width_cm) : null,
            rr.gsm != null ? parseFloat(rr.gsm) : null,
          );
          const nextActW = rr.actual_weight_kg != null && restoreWt > 0
            ? Math.round((Number(rr.actual_weight_kg) + restoreWt) * 1000) / 1000
            : rr.actual_weight_kg != null ? Number(rr.actual_weight_kg) : null;
          await client.query(
            `UPDATE fabric_rolls SET length_m=$3, calculated_weight_kg=$4, actual_weight_kg=$6, status=$5, updated_at=now() WHERE id=$1 AND company_id=$2`,
            [m.roll_id, companyId, newLen, calcWt, newStatus, nextActW],
          );
          await client.query(
            `INSERT INTO inventory_movements
               (company_id, roll_id, movement_type, from_warehouse_id, to_warehouse_id,
                old_status, new_status, length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id)
             VALUES ($1,$2,'STATUS_CHANGE',$3,$3,$4,$5,$6,$7,'INVENTORY_WASTE',$8,$9,$10,$11)`,
            [companyId, m.roll_id, m.from_warehouse_id, rr.status, newStatus, restoreLen, restoreWt > 0 ? restoreWt : null, id, wasteNo, `عكس إهلاك ${wasteNo}`, userId],
          );
          rr.length_m = String(newLen);
          rr.status = newStatus;
          if (nextActW != null) rr.actual_weight_kg = String(nextActW);
        }
        await reverseInventoryWasteGl(client, {
          companyId,
          wasteId: id,
          wasteNo,
          userId,
        });
      }

      await client.query(
        `UPDATE inventory_waste_records SET status='CANCELLED', cancelled_at=now(), updated_at=now()
         WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const row = await pool.query(
      `SELECT w.*, wh.name AS warehouse_name
       FROM inventory_waste_records w
       LEFT JOIN warehouses wh ON wh.id = w.warehouse_id AND wh.company_id = w.company_id
       WHERE w.id=$1`,
      [id],
    );
    return reply.send({ ok: true, data: row.rows[0] });
  });
};
