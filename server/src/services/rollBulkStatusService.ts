/**
 * N-0234: التعطيل الجماعي وإعادة التفعيل للأتواب ضمن شاشة «أتواب الأقمشة».
 * - يعيد استخدام آلية التعطيل المعتمدة في النظام (status = 'INACTIVE' / 'AVAILABLE') بلا حذف نهائي وبلا أي قيود محاسبية.
 * - معزول بالكامل بـ company_id ونطاق مستودعات المستخدم (user_warehouses) — يعمل على مصر وتركيا وسوريا بلا أي تخصيص.
 * - يتحقق ديناميكياً من كافة جداول المفاتيح الأجنبية المرتبطة بـ fabric_rolls، ومن جدول inventory_movements.
 * - يسمح بتعطيل الأتواب المرتبطة بالاستيراد الافتتاحي فقط (OPENING / STOCK_IMPORT + STATUS_CHANGE بين AVAILABLE/INACTIVE)، مع حفظ تاريخها بالكامل.
 * - ينفّذ العملية كاملةً ذرياً ضمن معاملة واحدة (FOR UPDATE مرتّب بـ id) أو يلغيها بالكامل عند وجود أي توب ممنوع/تعارض.
 * - يسجّل تفاصيل العملية (المستخدم، التاريخ، السبب، العدد، الأمتار، الأوزان، الباركودات) في audit_logs وinventory_movements.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { validateStatusTransition, type RollStatus } from '../utils/rollHelpers.js';

type Db = Pick<Pool | PoolClient, 'query'>;

export type BulkRollStatusAction = 'DEACTIVATE' | 'REACTIVATE';

export interface BulkRollStatusRollReport {
  id: string;
  barcode: string;
  rollNo: string | null;
  itemId: string;
  itemName: string;
  itemCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  colorName: string;
  colorCode: string;
  warehouseId: string;
  warehouseName: string;
  status: RollStatus;
  entryBasis: 'LENGTH' | 'WEIGHT';
  lengthM: number;
  weightKg: number;
  eligible: boolean;
  blockingReasons: string[];
  hasOpeningImportHistory: boolean;
}

export interface BulkRollStatusSummary {
  requestedCount: number;
  foundCount: number;
  eligibleCount: number;
  blockedCount: number;
  totalMeters: number;
  totalKg: number;
  eligibleMeters: number;
  eligibleKg: number;
  openingImportCount: number;
}

export interface BulkRollStatusPreviewResult {
  action: BulkRollStatusAction;
  targetStatus: 'INACTIVE' | 'AVAILABLE';
  canExecuteAll: boolean;
  missingIds: string[];
  unauthorizedCount: number;
  summary: BulkRollStatusSummary;
  rolls: BulkRollStatusRollReport[];
}

export interface BulkRollStatusApplyResult {
  batchId: string;
  referenceNo: string;
  action: BulkRollStatusAction;
  targetStatus: 'INACTIVE' | 'AVAILABLE';
  updatedCount: number;
  totalMeters: number;
  totalKg: number;
  reason: string;
  executedAt: string;
  barcodes: string[];
}

export interface BulkRollStatusAuditEntry {
  id: string;
  action: string;
  batchId: string | null;
  referenceNo: string | null;
  reason: string;
  username: string;
  fullName: string | null;
  createdAt: string;
  rollCount: number;
  totalMeters: number;
  totalKg: number;
  barcodes: string[];
  itemSummary: string[];
}

export class BulkRollStatusError extends Error {
  statusCode: number;
  code: string;
  preview?: BulkRollStatusPreviewResult;
  constructor(statusCode: number, code: string, message: string, preview?: BulkRollStatusPreviewResult) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.preview = preview;
  }
}

export const BULK_ROLL_MAX_BATCH = 500;
const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;

/** جداول تاريخ الاستيراد والطباعة فقط — لا تمنع التعطيل ولا تُحذف أبداً. */
const EXEMPT_FK_TABLES = new Set([
  'inventory_movements',
  'purchase_import_rows',
  'printed_labels',
  'sticker_print_events',
  'roll_sticker_prints',
]);

/** تسميات عربية واضحة لكل جدول مرتبط قد يمنع تعطيل أو إعادة تفعيل التوب. */
const FK_REASON_LABELS: Record<string, string> = {
  sales_invoice_lines: 'مرتبط بفاتورة بيع',
  purchase_invoice_lines: 'مرتبط بفاتورة شراء',
  inventory_roll_reservations: 'مرتبط بحجز طلبية',
  stock_reservation_rolls: 'مرتبط بحجز بضاعة',
  inventory_transfer_lines: 'مرتبط بتحويل مخزني',
  inventory_waste_lines: 'مرتبط بسند هالك أو إتلاف',
  intake_dispatch_slip_lines: 'مرتبط بإرسالية إدخال',
  external_job_lines: 'مرتبط بمهمة مصنعية خارجية',
  external_job_return_lines: 'مرتبط باستلام مصنعية خارجية',
  external_job_service_rolls: 'مرتبط بخدمة مصنعية خارجية',
  external_service_billing_rolls: 'مرتبط بفوترة خدمة مصنعية',
  external_service_cost_loads: 'مرتبط بتحميل تكلفة خدمة مصنعية',
  external_service_cost_load_adjustments: 'مرتبط بتسوية تكلفة مصنعية',
  external_job_compensation_rolls: 'مرتبط بتعويض إعادة تصنيع',
  fabric_roll_cuts: 'مرتبط بسجل قص أتواب',
  stock_cut_lines: 'مرتبط بإرسالية قص مخزني',
  inspection_dispatch_lines: 'مرتبط بإرسالية فحص وجودة',
  inspection_result_pieces: 'مرتبط بنتيجة فحص وجودة',
  order_line_raw_links: 'مرتبط بخام طلبية',
  manufacturing_cost_allocations: 'مرتبط بتوزيع تكلفة تصنيع',
  sales_line_admin_cost: 'مرتبط بتكلفة إدارية لبند بيع',
  stocktake_scans: 'مرتبط بمسح جرد مخزني',
  fabric_rolls: 'توب أصل لقطعة مقصوصة',
};

export const MOVEMENT_LABELS: Record<string, string> = {
  SALE: 'بيع',
  RESERVE: 'حجز',
  RELEASE_RESERVATION: 'فك حجز',
  TRANSFER_OUT: 'تحويل صادر',
  TRANSFER_IN: 'تحويل وارد',
  EXTERNAL_JOB_SENT: 'إرسال مصنعية خارجية',
  EXTERNAL_JOB_RETURNED: 'استلام مصنعية خارجية',
  CUT: 'قص',
  RETURN: 'مرتجع',
  PURCHASE_RECEIPT: 'استلام شراء',
  DAMAGE: 'تالف/هالك',
  ADJUSTMENT: 'تسوية مخزنية',
  INTERNAL_PRODUCTION: 'إنتاج داخلي',
  LOCATION_MOVE: 'نقل موقع',
  MANUAL_CREATE: 'إدخال يدوي',
  OPENING: 'رصيد افتتاحي غير مستورد',
  STATUS_CHANGE: 'تغيير حالة سابق',
};

export const REACTIVATE_BLOCKING_MOVEMENTS = new Set([
  'SALE',
  'CUT',
  'DAMAGE',
  'TRANSFER_OUT',
  'EXTERNAL_JOB_SENT',
  'INTERNAL_PRODUCTION',
]);

function normalizeIds(rollIds: string[]): string[] {
  return [...new Set(rollIds.map((x) => x.trim()).filter(Boolean))];
}

function fkLabel(tableName: string): string {
  return FK_REASON_LABELS[tableName] ?? `مرتبط بسجل نظام (${tableName})`;
}

/** يمنع تعطيل توب مرتبط بأي جدول تشغيلي أو مالي بخلاف سجل الاستيراد والطباعة. */
export async function scanDynamicFkRefs(
  db: Db,
  rollIds: string[],
  ignoreTables: ReadonlySet<string> = new Set(),
  /** الجدول المرجوع إليه: الأتواب افتراضياً، أو دفعات الخيط. */
  target: 'fabric_rolls' | 'yarn_lots' = 'fabric_rolls',
): Promise<Map<string, Set<string>>> {
  const refsByRoll = new Map<string, Set<string>>();
  if (!rollIds.length) return refsByRoll;

  // استعلام pg_constraint المباشر أسرع بآلاف المرات من information_schema (حوالي 1ms بدل 12s)
  const fkColsQ = await db.query<{ table_schema: string; table_name: string; column_name: string }>(
    `SELECT DISTINCT n.nspname AS table_schema, c.relname AS table_name, a.attname AS column_name
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class rc ON rc.oid = con.confrelid
       JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       JOIN unnest(con.conkey) AS ck(attnum) ON true
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ck.attnum
      WHERE con.contype = 'f'
        AND n.nspname = current_schema()
        AND rn.nspname = current_schema()
        AND rc.relname = $1
        AND a.attname <> 'company_id'
      ORDER BY c.relname, a.attname`,
    [target],
  );

  for (const fk of fkColsQ.rows) {
    if (EXEMPT_FK_TABLES.has(fk.table_name) || ignoreTables.has(fk.table_name)) continue;
    // نتحقق من صحة أسماء المعرّفات حرفياً قبل التضمين (قادمة من information_schema)
    if (!/^[a-z0-9_]+$/i.test(fk.table_schema) || !/^[a-z0-9_]+$/i.test(fk.table_name) || !/^[a-z0-9_]+$/i.test(fk.column_name)) continue;
    const hitQ = await db.query<{ roll_id: string }>(
      `SELECT DISTINCT "${fk.column_name}"::text AS roll_id
         FROM "${fk.table_schema}"."${fk.table_name}"
        WHERE "${fk.column_name}" = ANY($1::uuid[])`,
      [rollIds],
    );
    const label = fkLabel(fk.table_name);
    for (const row of hitQ.rows) {
      if (!row.roll_id) continue;
      const set = refsByRoll.get(row.roll_id) ?? new Set<string>();
      set.add(label);
      refsByRoll.set(row.roll_id, set);
    }
  }
  return refsByRoll;
}

function rollQtySplit(row: { entry_basis: string | null; length_m: string | number; actual_weight_kg: string | number | null; calculated_weight_kg: string | number | null }) {
  const basis: 'LENGTH' | 'WEIGHT' = row.entry_basis === 'WEIGHT' ? 'WEIGHT' : 'LENGTH';
  const rawLen = Number(row.length_m) || 0;
  const rawWeight = Number(row.actual_weight_kg ?? row.calculated_weight_kg ?? 0) || 0;
  if (basis === 'WEIGHT') {
    return { entryBasis: basis, lengthM: 0, weightKg: r3(rawLen > 0 ? rawLen : rawWeight) };
  }
  return { entryBasis: basis, lengthM: r3(rawLen), weightKg: r3(rawWeight) };
}

async function evaluateBatch(
  db: Db,
  companyId: string,
  rawRollIds: string[],
  action: BulkRollStatusAction,
  authorizedWarehouseIds: string[] | null,
  lockRows: boolean,
): Promise<{
  preview: BulkRollStatusPreviewResult;
  rawRowsById: Map<string, { id: string; status: RollStatus; warehouse_id: string; barcode: string; item_name: string; item_code: string; warehouse_name: string; entry_basis: 'LENGTH' | 'WEIGHT'; lengthM: number; weightKg: number }>;
}> {
  const rollIds = normalizeIds(rawRollIds);
  if (!rollIds.length) {
    throw new BulkRollStatusError(400, 'VALIDATION', 'يجب تحديد توب واحد على الأقل');
  }
  if (rollIds.length > BULK_ROLL_MAX_BATCH) {
    throw new BulkRollStatusError(400, 'VALIDATION', `الحد الأقصى للدفعة الواحدة هو ${BULK_ROLL_MAX_BATCH} توب`);
  }

  const targetStatus: 'INACTIVE' | 'AVAILABLE' = action === 'DEACTIVATE' ? 'INACTIVE' : 'AVAILABLE';

  if (lockRows) {
    // قفل الأتواب بترتيب ثابت لـ id لتفادي الـ deadlock عند التزامن
    await db.query(
      `SELECT id FROM fabric_rolls WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [companyId, rollIds],
    );
  }

  const rowsQ = await db.query<{
    id: string;
    barcode: string;
    roll_no: string | null;
    item_id: string;
    item_name: string;
    item_code: string;
    item_active: boolean;
    fabric_stage: 'RAW' | 'FINISHED' | null;
    color_name: string;
    color_code: string;
    warehouse_id: string;
    warehouse_name: string;
    warehouse_active: boolean;
    status: RollStatus;
    entry_basis: 'LENGTH' | 'WEIGHT' | null;
    length_m: string;
    actual_weight_kg: string | null;
    calculated_weight_kg: string | null;
    unit_cost: string | null;
    purchase_invoice_no: string | null;
    supplier_id: string | null;
    intake_operation_id: string | null;
    import_batch_id: string | null;
    has_active_barcode_dup: boolean;
    has_opening_import_row: boolean;
  }>(
    `SELECT fr.id, fr.barcode, fr.roll_no, fr.item_id,
            COALESCE(fi.name, '') AS item_name,
            ${commercialItemCodeSql('fi')} AS item_code,
            COALESCE(fi.is_active, false) AS item_active,
            fi.fabric_stage,
            COALESCE(NULLIF(fc.name_ar, ''), fc.name_tr, '') AS color_name,
            COALESCE(NULLIF(fc.color_code, ''), fc.supplier_color_code, '') AS color_code,
            fr.warehouse_id,
            COALESCE(w.name, 'مستودع') AS warehouse_name,
            COALESCE(w.is_active, false) AS warehouse_active,
            fr.status, fr.entry_basis, fr.length_m,
            fr.actual_weight_kg, fr.calculated_weight_kg,
            CASE WHEN fr.general_cost_item_id IS NULL THEN fr.unit_cost END AS unit_cost, fr.purchase_invoice_no, fr.supplier_id, fr.intake_operation_id, fr.import_batch_id,
            EXISTS (
              SELECT 1 FROM fabric_rolls dup
               WHERE dup.company_id = fr.company_id
                 AND dup.barcode = fr.barcode
                 AND dup.id <> fr.id
                 AND dup.status <> 'INACTIVE'
            ) AS has_active_barcode_dup,
            EXISTS (
              SELECT 1 FROM purchase_import_rows pir
               WHERE pir.company_id = fr.company_id AND pir.created_roll_id = fr.id
            ) AS has_opening_import_row
       FROM fabric_rolls fr
       LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
       LEFT JOIN warehouses w ON w.id = fr.warehouse_id AND w.company_id = fr.company_id
      WHERE fr.company_id = $1 AND fr.id = ANY($2::uuid[])
      ORDER BY fr.barcode, fr.id`,
    [companyId, rollIds],
  );

  const authSet = authorizedWarehouseIds === null ? null : new Set(authorizedWarehouseIds);
  const visibleRows = authSet === null
    ? rowsQ.rows
    : rowsQ.rows.filter((r) => authSet.has(r.warehouse_id));
  const unauthorizedCount = rowsQ.rows.length - visibleRows.length;
  const foundSet = new Set(rowsQ.rows.map((r) => r.id));
  const missingIds = rollIds.filter((id) => !foundSet.has(id));

  const visibleIds = visibleRows.map((r) => r.id);

  // جلب حركات المخزون والجداول المرتبطة دفعة واحدة بلا N+1
  const movsByRoll = new Map<string, Array<{ movement_type: string; reference_type: string | null; old_status: string | null; new_status: string | null }>>();
  if (visibleIds.length > 0) {
    const movQ = await db.query<{
      roll_id: string;
      movement_type: string;
      reference_type: string | null;
      old_status: string | null;
      new_status: string | null;
    }>(
      `SELECT roll_id, movement_type, reference_type, old_status, new_status
         FROM inventory_movements
        WHERE company_id = $1 AND roll_id = ANY($2::uuid[])`,
      [companyId, visibleIds],
    );
    for (const m of movQ.rows) {
      const list = movsByRoll.get(m.roll_id) ?? [];
      list.push(m);
      movsByRoll.set(m.roll_id, list);
    }
  }

  const fkRefsByRoll = visibleIds.length > 0 ? await scanDynamicFkRefs(db, visibleIds) : new Map<string, Set<string>>();

  const reports: BulkRollStatusRollReport[] = [];
  const rawRowsById = new Map<string, { id: string; status: RollStatus; warehouse_id: string; barcode: string; item_name: string; item_code: string; warehouse_name: string; entry_basis: 'LENGTH' | 'WEIGHT'; lengthM: number; weightKg: number }>();

  let totalMeters = 0;
  let totalKg = 0;
  let eligibleMeters = 0;
  let eligibleKg = 0;
  let openingImportCount = 0;

  for (const r of visibleRows) {
    const qty = rollQtySplit(r);
    const reasons: string[] = [];
    const movs = movsByRoll.get(r.id) ?? [];
    const fkSet = fkRefsByRoll.get(r.id);
    const hasOpeningImportHistory = Boolean(
      r.has_opening_import_row
      || movs.some((m) => m.movement_type === 'OPENING' && m.reference_type === 'STOCK_IMPORT'),
    );
    if (hasOpeningImportHistory) openingImportCount += 1;

    const transitionErr = validateStatusTransition(r.status, targetStatus);
    if (transitionErr) reasons.push(transitionErr);

    if (action === 'DEACTIVATE') {
      if (r.status !== 'AVAILABLE') {
        const statusAr: Record<RollStatus, string> = {
          AVAILABLE: 'متاح',
          RESERVED: 'محجوز',
          SOLD: 'مباع',
          DAMAGED: 'تالف',
          TRANSFERRED: 'محوّل',
          INACTIVE: 'معطّل مسبقاً',
          AT_EXTERNAL_JOB: 'قيد المصنعية الخارجية',
        };
        reasons.push(`حالة التوب الحالية «${statusAr[r.status] ?? r.status}» — يسمح بتعطيل الأتواب المتاحة فقط`);
      }
      if (r.unit_cost !== null && Number(r.unit_cost) > 0) {
        reasons.push('يحتوي على تكلفة مسجلة');
      }
      if (r.purchase_invoice_no && r.purchase_invoice_no.trim() !== '') {
        reasons.push('مرتبط برقم فاتورة شراء');
      }
      if (r.supplier_id) {
        reasons.push('مرتبط بمورد');
      }
      if (r.intake_operation_id) {
        reasons.push('مرتبط بعملية إدخال');
      }

      // فحص الحركات: المسموح فقط OPENING/STOCK_IMPORT أو STATUS_CHANGE بين AVAILABLE و INACTIVE
      const blockedMovLabels = new Set<string>();
      for (const m of movs) {
        const isOpeningImport = m.movement_type === 'OPENING' && m.reference_type === 'STOCK_IMPORT';
        const isAllowedStatusToggle = m.movement_type === 'STATUS_CHANGE'
          && (m.old_status === 'AVAILABLE' || m.old_status === 'INACTIVE')
          && (m.new_status === 'AVAILABLE' || m.new_status === 'INACTIVE')
          && (!m.reference_type || m.reference_type === 'ROLL_BULK_DEACTIVATE' || m.reference_type === 'ROLL_BULK_REACTIVATE');
        if (!isOpeningImport && !isAllowedStatusToggle) {
          blockedMovLabels.add(MOVEMENT_LABELS[m.movement_type] ?? m.movement_type);
        }
      }
      if (blockedMovLabels.size > 0) {
        reasons.push(`عليه حركات تشغيلية: ${[...blockedMovLabels].join('، ')}`);
      }
      if (fkSet && fkSet.size > 0) {
        for (const lbl of fkSet) reasons.push(lbl);
      }
    } else {
      // REACTIVATE: التحقق من عدم وجود تعارضات
      if (r.status !== 'INACTIVE') {
        reasons.push('التوب ليس في حالة «غير فعّال»');
      }
      if ((Number(r.length_m) || 0) <= 0) {
        reasons.push('طول/وزن التوب يساوي صفراً — لا يمكن إعادة تفعيله');
      }
      if (r.barcode.includes('~VOID~')) {
        reasons.push('باركود التوب مؤرشف (~VOID~) ولا يمكن إعادة تفعيله مباشرة');
      }
      if (r.has_active_barcode_dup) {
        reasons.push('يوجد توب فعّال آخر يحمل الباركود نفسه داخل الفرع');
      }
      if (!r.item_active) {
        reasons.push('الخامة المرتبطة معطّلة أو غير موجودة');
      }
      if (!r.warehouse_active) {
        reasons.push('المستودع المرتبط معطّل أو غير موجود');
      }

      const blockedMovLabels = new Set<string>();
      for (const m of movs) {
        if (REACTIVATE_BLOCKING_MOVEMENTS.has(m.movement_type)) {
          blockedMovLabels.add(MOVEMENT_LABELS[m.movement_type] ?? m.movement_type);
        }
      }
      if (blockedMovLabels.size > 0) {
        reasons.push(`تعارض مع حركات سابقة: ${[...blockedMovLabels].join('، ')}`);
      }
      if (fkSet && fkSet.size > 0) {
        for (const lbl of fkSet) reasons.push(lbl);
      }
    }

    const uniqueReasons = [...new Set(reasons)];
    const eligible = uniqueReasons.length === 0;
    totalMeters = r3(totalMeters + qty.lengthM);
    totalKg = r3(totalKg + qty.weightKg);
    if (eligible) {
      eligibleMeters = r3(eligibleMeters + qty.lengthM);
      eligibleKg = r3(eligibleKg + qty.weightKg);
    }

    reports.push({
      id: r.id,
      barcode: r.barcode,
      rollNo: r.roll_no,
      itemId: r.item_id,
      itemName: r.item_name,
      itemCode: r.item_code,
      stage: r.fabric_stage,
      colorName: r.color_name,
      colorCode: r.color_code,
      warehouseId: r.warehouse_id,
      warehouseName: r.warehouse_name,
      status: r.status,
      entryBasis: qty.entryBasis,
      lengthM: qty.lengthM,
      weightKg: qty.weightKg,
      eligible,
      blockingReasons: uniqueReasons,
      hasOpeningImportHistory,
    });

    rawRowsById.set(r.id, {
      id: r.id,
      status: r.status,
      warehouse_id: r.warehouse_id,
      barcode: r.barcode,
      item_name: r.item_name,
      item_code: r.item_code,
      warehouse_name: r.warehouse_name,
      entry_basis: qty.entryBasis,
      lengthM: qty.lengthM,
      weightKg: qty.weightKg,
    });
  }

  const eligibleCount = reports.filter((x) => x.eligible).length;
  const blockedCount = reports.length - eligibleCount;
  const canExecuteAll = missingIds.length === 0 && unauthorizedCount === 0 && blockedCount === 0 && eligibleCount === rollIds.length;

  return {
    preview: {
      action,
      targetStatus,
      canExecuteAll,
      missingIds,
      unauthorizedCount,
      summary: {
        requestedCount: rollIds.length,
        foundCount: visibleRows.length,
        eligibleCount,
        blockedCount,
        totalMeters,
        totalKg,
        eligibleMeters,
        eligibleKg,
        openingImportCount,
      },
      rolls: reports,
    },
    rawRowsById,
  };
}

export async function previewBulkRollStatusChange(
  db: Db,
  companyId: string,
  input: {
    rollIds: string[];
    action: BulkRollStatusAction;
    authorizedWarehouseIds: string[] | null;
  },
): Promise<BulkRollStatusPreviewResult> {
  const { preview } = await evaluateBatch(db, companyId, input.rollIds, input.action, input.authorizedWarehouseIds, false);
  return preview;
}

export async function applyBulkRollStatusChange(
  pool: Pool,
  companyId: string,
  actor: { userId: string; username: string },
  input: {
    rollIds: string[];
    action: BulkRollStatusAction;
    reason: string;
    authorizedWarehouseIds: string[] | null;
  },
): Promise<BulkRollStatusApplyResult> {
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 3) {
    throw new BulkRollStatusError(400, 'VALIDATION', 'سبب العملية إلزامي (3 أحرف على الأقل)');
  }
  if (reason.length > 500) {
    throw new BulkRollStatusError(400, 'VALIDATION', 'سبب العملية طويل جداً (الحد الأقصى 500 حرف)');
  }
  const rollIds = normalizeIds(input.rollIds);
  if (!rollIds.length) {
    throw new BulkRollStatusError(400, 'VALIDATION', 'يجب تحديد توب واحد على الأقل');
  }
  if (rollIds.length > BULK_ROLL_MAX_BATCH) {
    throw new BulkRollStatusError(400, 'VALIDATION', `الحد الأقصى للدفعة الواحدة هو ${BULK_ROLL_MAX_BATCH} توب`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { preview, rawRowsById } = await evaluateBatch(
      client,
      companyId,
      rollIds,
      input.action,
      input.authorizedWarehouseIds,
      true,
    );

    if (preview.unauthorizedCount > 0) {
      throw new BulkRollStatusError(
        403,
        'WAREHOUSE_FORBIDDEN',
        'بعض الأتواب المحددة تقع خارج مستودعاتك المصرّح بها — تم إلغاء العملية بالكامل',
        preview,
      );
    }
    if (preview.missingIds.length > 0) {
      throw new BulkRollStatusError(
        404,
        'NOT_FOUND',
        `تعذّر العثور على ${preview.missingIds.length} توب ضمن الفرع الحالي — تم إلغاء العملية بالكامل`,
        preview,
      );
    }
    if (!preview.canExecuteAll) {
      throw new BulkRollStatusError(
        409,
        'BULK_STATUS_BLOCKED',
        `لا يمكن تنفيذ الدفعة لأن ${preview.summary.blockedCount} توب غير مؤهل — لم يُعدَّل أي توب`,
        preview,
      );
    }

    const batchId = randomUUID();
    const referenceNo = `BRS-${batchId.slice(0, 8).toUpperCase()}`;
    const targetStatus = preview.targetStatus;
    const referenceType = input.action === 'DEACTIVATE' ? 'ROLL_BULK_DEACTIVATE' : 'ROLL_BULK_REACTIVATE';
    const auditAction = input.action === 'DEACTIVATE' ? 'ROLLS_BULK_DEACTIVATED' : 'ROLLS_BULK_REACTIVATED';

    await client.query(
      `UPDATE fabric_rolls
          SET status = $3, updated_at = now()
        WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, rollIds, targetStatus],
    );

    const rollAuditDetails: Array<Record<string, unknown>> = [];
    const itemCountMap = new Map<string, number>();
    const barcodes: string[] = [];

    for (const id of rollIds) {
      const rr = rawRowsById.get(id)!;
      barcodes.push(rr.barcode);
      const itemKey = rr.item_code ? `${rr.item_name} (${rr.item_code})` : rr.item_name;
      itemCountMap.set(itemKey, (itemCountMap.get(itemKey) ?? 0) + 1);

      await client.query(
        `INSERT INTO inventory_movements
           (company_id, roll_id, movement_type, from_warehouse_id, to_warehouse_id,
            old_status, new_status, length_delta_m, weight_delta_kg,
            reference_type, reference_id, reference_no, notes, created_by_user_id)
         VALUES ($1,$2,'STATUS_CHANGE',$3,$3,$4,$5,0,0,$6,$7,$8,$9,$10)`,
        [companyId, rr.id, rr.warehouse_id, rr.status, targetStatus, referenceType, batchId, referenceNo, reason, actor.userId],
      );

      rollAuditDetails.push({
        id: rr.id,
        barcode: rr.barcode,
        itemName: rr.item_name,
        itemCode: rr.item_code,
        warehouseId: rr.warehouse_id,
        warehouseName: rr.warehouse_name,
        oldStatus: rr.status,
        newStatus: targetStatus,
        entryBasis: rr.entry_basis,
        lengthM: rr.lengthM,
        weightKg: rr.weightKg,
      });
    }

    const itemSummary = [...itemCountMap.entries()].map(([label, count]) => `${label}: ${count} توب`);
    const executedAt = new Date().toISOString();

    await client.query(
      `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, 'fabric_roll_batch', $4, $5::jsonb)`,
      [
        companyId,
        actor.userId,
        auditAction,
        batchId,
        JSON.stringify({
          batchId,
          referenceNo,
          action: input.action,
          targetStatus,
          reason,
          userId: actor.userId,
          username: actor.username,
          rollCount: rollIds.length,
          totalMeters: preview.summary.eligibleMeters,
          totalKg: preview.summary.eligibleKg,
          itemSummary,
          barcodes,
          rolls: rollAuditDetails,
          executedAt,
        }),
      ],
    );

    await client.query('COMMIT');
    return {
      batchId,
      referenceNo,
      action: input.action,
      targetStatus,
      updatedCount: rollIds.length,
      totalMeters: preview.summary.eligibleMeters,
      totalKg: preview.summary.eligibleKg,
      reason,
      executedAt,
      barcodes,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { /* ignore */ });
    throw err;
  } finally {
    client.release();
  }
}

export async function listBulkRollStatusAudit(
  db: Db,
  companyId: string,
  authorizedWarehouseIds: string[] | null,
  limit = 50,
): Promise<BulkRollStatusAuditEntry[]> {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
  const res = await db.query<{
    id: string;
    action: string;
    entity_id: string | null;
    details: any;
    created_at: string;
    username: string | null;
    full_name: string | null;
  }>(
    `SELECT a.id, a.action, a.entity_id, a.details, a.created_at::text,
            u.username, u.full_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
      WHERE a.company_id = $1
        AND a.entity_type = 'fabric_roll_batch'
        AND a.action IN ('ROLLS_BULK_DEACTIVATED', 'ROLLS_BULK_REACTIVATED')
      ORDER BY a.created_at DESC
      LIMIT $2`,
    [companyId, safeLimit],
  );

  const authSet = authorizedWarehouseIds === null ? null : new Set(authorizedWarehouseIds);
  const out: BulkRollStatusAuditEntry[] = [];
  for (const row of res.rows) {
    const d = row.details ?? {};
    const rollsArr = Array.isArray(d.rolls) ? d.rolls : [];
    // عزل المستودعات: لا يُظهر لمستخدم مقيّد أي دفعة تتضمن مستودعاً خارج صلاحياته
    if (authSet !== null) {
      const allAuthorized = rollsArr.length > 0 && rollsArr.every((rr: any) => authSet.has(String(rr.warehouseId ?? '')));
      if (!allAuthorized) continue;
    }
    out.push({
      id: row.id,
      action: row.action,
      batchId: row.entity_id ?? d.batchId ?? null,
      referenceNo: d.referenceNo ?? null,
      reason: String(d.reason ?? ''),
      username: String(row.username ?? d.username ?? '—'),
      fullName: row.full_name ?? null,
      createdAt: row.created_at,
      rollCount: Number(d.rollCount ?? rollsArr.length ?? 0),
      totalMeters: r3(Number(d.totalMeters ?? 0)),
      totalKg: r3(Number(d.totalKg ?? 0)),
      barcodes: Array.isArray(d.barcodes) ? d.barcodes.map(String) : [],
      itemSummary: Array.isArray(d.itemSummary) ? d.itemSummary.map(String) : [],
    });
  }
  return out;
}
