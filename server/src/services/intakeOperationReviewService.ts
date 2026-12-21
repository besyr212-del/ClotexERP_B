import type { PoolClient } from 'pg';
import { z } from 'zod';
import { insertAuditLog } from './auditLogService.js';
import { calcWeight } from '../utils/rollHelpers.js';

/**
 * مراجعة واستكمال عملية إدخال غير منتهية (N-0213 استكمال):
 *  - عرض كل أتواب العملية مع بياناتها (دون أي بيانات مالية).
 *  - تعديل/إزالة توب محمي: العملية مسودة، التوب متاح وليس عليه حركة لاحقة.
 *  - فحص تطابق العدد قبل الإنهاء.
 * لا يُنشئ أتواباً ولا يمسّ الباركودات؛ الإضافة تتم بشاشة الإدخال الأصلية.
 */

const bad = (message: string, code = 'VALIDATION'): never => {
  throw Object.assign(new Error(message), { code });
};

/** حركات تمنع تعديل التوب/إزالته: أي حركة غير الإنشاء/التعديل ضمن هذه العملية نفسها. */
const LATER_MOVEMENTS_SQL = `
  SELECT count(*)::int AS n FROM inventory_movements m
   WHERE m.company_id = $1 AND m.roll_id = $2
     AND m.movement_type NOT IN ('MANUAL_CREATE', 'EXTERNAL_JOB_RETURNED')
     AND (m.reference_type IS DISTINCT FROM 'INTAKE_OPERATION' OR m.reference_id::text IS DISTINCT FROM $3)`;

export interface ReviewRollRow {
  id: string;
  barcode: string;
  roll_no: string | null;
  status: string;
  item_id: string;
  item_name: string;
  item_code: string | null;
  design_code: string | null;
  variant_id: string | null;
  variant_code: string | null;
  color_id: string | null;
  color_code: string | null;
  color_name: string | null;
  length_m: number;
  weight_kg: number | null;
  entry_basis: string;
  width_cm: number | null;
  gsm: number | null;
  lot_no: string | null;
  notes: string | null;
  created_at: string;
  later_movements: number;
  editable: boolean;
  block_reason: string | null;
}

export async function getIntakeOperationReview(client: PoolClient, companyId: string, operationId: string) {
  const op = (await client.query(
    `SELECT o.id, o.order_no, o.action_type, o.status, o.movement_date::text AS movement_date, o.created_at::text AS created_at,
            o.warehouse_id, w.name AS warehouse_name,
            COALESCE(c.name, s.name) AS party_name, CASE WHEN o.customer_id IS NOT NULL THEN 'customer' WHEN o.supplier_id IS NOT NULL THEN 'supplier' ELSE NULL END AS party_kind,
            COALESCE(NULLIF(btrim(u.full_name), ''), u.username) AS created_by_name,
            o.result_return_invoice_id, o.result_dispatch_slip_id, o.result_sales_invoice_id, o.result_external_job_id,
            o.original_sales_invoice_id, o.external_invoice_no
       FROM intake_operations o
       LEFT JOIN warehouses w ON w.id = o.warehouse_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN suppliers s ON s.id = o.supplier_id
       LEFT JOIN users u ON u.id = o.created_by_user_id
      WHERE o.id = $1 AND o.company_id = $2`, [operationId, companyId])).rows[0];
  if (!op) bad('عملية الإدخال غير موجودة', 'NOT_FOUND');

  const rolls = (await client.query(
    `SELECT r.id, r.barcode, r.roll_no, r.status, r.item_id, i.name AS item_name, i.internal_code AS item_code, i.design_code,
            r.variant_id, v.variant_code, r.color_id, fc.color_code, fc.name_ar AS color_name,
            r.length_m::float8 AS length_m,
            COALESCE(r.actual_weight_kg, r.calculated_weight_kg)::float8 AS weight_kg,
            r.entry_basis, r.width_cm::float8 AS width_cm, r.gsm::float8 AS gsm, r.lot_no, r.notes, r.created_at::text AS created_at,
            (SELECT count(*)::int FROM inventory_movements m
              WHERE m.company_id = r.company_id AND m.roll_id = r.id
                AND m.movement_type NOT IN ('MANUAL_CREATE', 'EXTERNAL_JOB_RETURNED')
                AND (m.reference_type IS DISTINCT FROM 'INTAKE_OPERATION' OR m.reference_id IS DISTINCT FROM r.intake_operation_id)) AS later_movements
       FROM fabric_rolls r
       JOIN fabric_items i ON i.id = r.item_id
       LEFT JOIN fabric_item_variants v ON v.id = r.variant_id
       LEFT JOIN fabric_colors fc ON fc.id = r.color_id
      WHERE r.intake_operation_id = $1 AND r.company_id = $2
      ORDER BY i.name, v.variant_code NULLS LAST, fc.name_ar NULLS LAST, r.created_at, r.barcode`, [operationId, companyId])).rows as Array<Omit<ReviewRollRow, 'editable' | 'block_reason'>>;

  const draft = op.status === 'DRAFT';
  const out: ReviewRollRow[] = rolls.map((r) => {
    let block: string | null = null;
    if (!draft) block = 'العملية منتهية';
    else if (r.status !== 'AVAILABLE') block = `حالة التوب ${r.status} وليست متاحاً`;
    else if (r.later_movements > 0) block = 'عليه حركات لاحقة (نقل/قص/بيع/فحص…)';
    return { ...r, editable: block === null, block_reason: block };
  });
  return { operation: op, rolls: out };
}

const reasonSchema = z.string().trim().min(3, 'السبب مطلوب (3 أحرف على الأقل)').max(500);

export const updateReviewRollSchema = z.object({
  reason: reasonSchema,
  lengthM: z.coerce.number().positive().max(100000).optional(),
  weightKg: z.coerce.number().positive().max(100000).optional(),
  widthCm: z.coerce.number().positive().max(10000).nullable().optional(),
  gsm: z.coerce.number().positive().max(10000).nullable().optional(),
  lotNo: z.string().trim().max(100).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  colorId: z.string().uuid().nullable().optional(),
  variantId: z.string().uuid().nullable().optional(),
});

export const removeReviewRollSchema = z.object({ reason: reasonSchema });

async function loadGuardedRoll(client: PoolClient, companyId: string, operationId: string, rollId: string) {
  const op = (await client.query<{ id: string; order_no: string; status: string }>(
    `SELECT id, order_no, status FROM intake_operations WHERE id=$1 AND company_id=$2 FOR UPDATE`, [operationId, companyId])).rows[0];
  if (!op) bad('عملية الإدخال غير موجودة', 'NOT_FOUND');
  if (op.status !== 'DRAFT') bad('العملية منتهية؛ لا يمكن تعديل أتوابها من هنا', 'INVALID_STATE');
  const roll = (await client.query<{
    id: string; barcode: string; status: string; item_id: string; color_id: string | null; variant_id: string | null;
    length_m: string; width_cm: string | null; gsm: string | null; actual_weight_kg: string | null; entry_basis: string;
    lot_no: string | null; notes: string | null;
  }>(
    `SELECT id, barcode, status, item_id, color_id, variant_id, length_m, width_cm, gsm, actual_weight_kg, entry_basis, lot_no, notes
       FROM fabric_rolls WHERE id=$1 AND company_id=$2 AND intake_operation_id=$3 FOR UPDATE`, [rollId, companyId, operationId])).rows[0];
  if (!roll) bad('التوب ليس ضمن هذه العملية', 'NOT_FOUND');
  if (roll.status !== 'AVAILABLE') bad(`التوب ${roll.barcode} حالته ${roll.status}؛ لا يُعدَّل ولا يُزال إلا المتاح`, 'INVALID_STATE');
  const later = (await client.query<{ n: number }>(LATER_MOVEMENTS_SQL, [companyId, rollId, operationId])).rows[0].n;
  if (later > 0) bad(`التوب ${roll.barcode} عليه حركات لاحقة (نقل/قص/بيع/فحص…)؛ لا يُعدَّل ولا يُزال من هنا`, 'INVALID_STATE');
  return { op, roll };
}

export async function updateIntakeOperationRoll(
  client: PoolClient, companyId: string, userId: string | null, operationId: string, rollId: string, raw: unknown,
) {
  const d = updateReviewRollSchema.parse(raw);
  const { op, roll } = await loadGuardedRoll(client, companyId, operationId, rollId);
  if (d.lengthM !== undefined && d.weightKg !== undefined) bad('حدّد الطول أو الوزن (أحدهما فقط)');
  const byWeight = roll.entry_basis === 'WEIGHT';
  if (byWeight && d.lengthM !== undefined) bad('هذا التوب مُدخل بالوزن؛ عدّل الوزن لا الطول');
  if (!byWeight && d.weightKg !== undefined) bad('هذا التوب مُدخل بالطول؛ عدّل الطول لا الوزن');

  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const changes: string[] = [];

  let length = Number(roll.length_m);
  let actualWeight = roll.actual_weight_kg == null ? null : Number(roll.actual_weight_kg);
  const newValue = byWeight ? d.weightKg : d.lengthM;
  if (newValue !== undefined && newValue !== length) {
    before[byWeight ? 'weightKg' : 'lengthM'] = length; after[byWeight ? 'weightKg' : 'lengthM'] = newValue;
    changes.push(`${byWeight ? 'الوزن' : 'الطول'}: ${length} ← ${newValue}`);
    length = newValue;
    if (byWeight) actualWeight = newValue;
  }
  let width = roll.width_cm == null ? null : Number(roll.width_cm);
  if (d.widthCm !== undefined && d.widthCm !== width) { before.widthCm = width; after.widthCm = d.widthCm; changes.push(`العرض: ${width ?? '—'} ← ${d.widthCm ?? '—'}`); width = d.widthCm; }
  let gsm = roll.gsm == null ? null : Number(roll.gsm);
  if (d.gsm !== undefined && d.gsm !== gsm) { before.gsm = gsm; after.gsm = d.gsm; changes.push(`GSM: ${gsm ?? '—'} ← ${d.gsm ?? '—'}`); gsm = d.gsm; }
  let lot = roll.lot_no;
  if (d.lotNo !== undefined && (d.lotNo || null) !== lot) { before.lotNo = lot; after.lotNo = d.lotNo || null; changes.push(`اللوط: ${lot ?? '—'} ← ${d.lotNo || '—'}`); lot = d.lotNo || null; }
  let notes = roll.notes;
  if (d.notes !== undefined && (d.notes || null) !== notes) { before.notes = notes; after.notes = d.notes || null; changes.push('الملاحظات'); notes = d.notes || null; }

  let colorId = roll.color_id;
  let variantId = roll.variant_id;
  if (d.variantId !== undefined && d.variantId !== variantId) {
    if (d.variantId) {
      const v = (await client.query<{ color_id: string }>(
        `SELECT color_id FROM fabric_item_variants WHERE id=$1 AND item_id=$2 AND company_id=$3`, [d.variantId, roll.item_id, companyId])).rows[0];
      if (!v) bad('تعريف الخامة/اللون غير تابع لخامة هذا التوب');
      // اللون يتبع التعريف دوماً
      if (d.colorId !== undefined && d.colorId !== v!.color_id) bad('اللون المرسل لا يطابق تعريف الخامة المختار');
      if (v!.color_id !== colorId) { before.colorId = colorId; after.colorId = v!.color_id; colorId = v!.color_id; }
    }
    before.variantId = variantId; after.variantId = d.variantId; changes.push('تعريف الخامة/اللون'); variantId = d.variantId;
  } else if (d.colorId !== undefined && d.colorId !== colorId) {
    if (d.colorId) {
      const c = await client.query('SELECT 1 FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)', [d.colorId, companyId]);
      if (!c.rows.length) bad('اللون غير موجود');
    }
    if (variantId) bad('التوب مرتبط بتعريف خامة/لون؛ غيّر التعريف بدل اللون وحده');
    before.colorId = colorId; after.colorId = d.colorId; changes.push('اللون'); colorId = d.colorId;
  }

  if (!changes.length) bad('لا توجد تغييرات');

  const calc = byWeight ? null : calcWeight(length, width, gsm);
  await client.query(
    `UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, width_cm=$6, gsm=$7, lot_no=$8, notes=$9,
            color_id=$10, variant_id=$11, updated_at=now()
      WHERE id=$1 AND company_id=$2`,
    [rollId, companyId, length, byWeight ? actualWeight : roll.actual_weight_kg, byWeight ? null : calc, width, gsm, lot, notes, colorId, variantId]);
  await client.query(
    `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
     VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE','INTAKE_OPERATION',$3,$4,$5,$6)`,
    [companyId, rollId, operationId, op.order_no, `تعديل قبل الإنهاء (${changes.join('، ')}). السبب: ${d.reason}`, userId]);
  await insertAuditLog(client, {
    companyId, userId, action: 'INTAKE_OPERATION_ROLL_EDITED', entityType: 'intake_operation', entityId: operationId,
    details: { orderNo: op.order_no, barcode: roll.barcode, reason: d.reason, before, after },
  });
  return { barcode: roll.barcode, changed: changes.length, changes };
}

/** إزالة توب أُدخل بالخطأ: يصير INACTIVE ويُفصل عن العملية (فلا يدخل الإنهاء ولا العدّ)، مع حركة وتدقيق. */
export async function removeIntakeOperationRoll(
  client: PoolClient, companyId: string, userId: string | null, operationId: string, rollId: string, raw: unknown,
) {
  const d = removeReviewRollSchema.parse(raw);
  const { op, roll } = await loadGuardedRoll(client, companyId, operationId, rollId);
  await client.query(
    `UPDATE fabric_rolls SET status='INACTIVE', intake_operation_id=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`, [rollId, companyId]);
  await client.query(
    `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
     VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','INACTIVE','INTAKE_OPERATION',$3,$4,$5,$6)`,
    [companyId, rollId, operationId, op.order_no, `إزالة من عملية الإدخال ${op.order_no} قبل الإنهاء. السبب: ${d.reason}`, userId]);
  await insertAuditLog(client, {
    companyId, userId, action: 'INTAKE_OPERATION_ROLL_REMOVED', entityType: 'intake_operation', entityId: operationId,
    details: { orderNo: op.order_no, barcode: roll.barcode, reason: d.reason, before: 'ضمن العملية', after: 'أُزيل (INACTIVE)' },
  });
  return { barcode: roll.barcode };
}

/** يمنع الإنهاء إن اختلف عدد الأتواب المعروض عن العدد الفعلي في قاعدة البيانات. */
export async function assertExpectedRollsCount(client: PoolClient, companyId: string, operationId: string, expected: unknown) {
  if (expected === undefined || expected === null) return;
  const n = Number(expected);
  if (!Number.isInteger(n) || n < 0) bad('عدد الأتواب المتوقع غير صالح');
  const actual = (await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM fabric_rolls WHERE intake_operation_id=$1 AND company_id=$2`, [operationId, companyId])).rows[0].n;
  if (actual !== n) bad(`اختلف عدد الأتواب: المعروض ${n} والفعلي ${actual}. أعد تحميل الشاشة وراجع الأتواب قبل الإنهاء`, 'INVALID_STATE');
}
