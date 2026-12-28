import type { PoolClient } from 'pg';
import { quantityToMeters } from './salesInvoiceService.js';
import { purchaseReturnBlock } from './returnInvoiceEligibilityService.js';
import { getRollReservation } from './rollReservationService.js';

const EPS = 1e-4;

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export type ReturnLineStockInput = {
  fabricRollId: string | null;
  quantity: number;
  unit: 'meter' | 'yard' | 'kg';
  /** سطر البيع الأصلي: يلزم لإرجاع كيلو من توب مُدخل بالطول (الأمتار المستعادة تناسبياً). */
  originalSalesInvoiceLineId?: string | null;
};

export type CogsLineForReturn = { quantityMeters: number; unitCostPerMeter: number | null };

/**
 * If any line carries a roll id with positive qty, every positive-qty line must specify a roll
 * (mixed monetary + physical lines would break stock vs GL alignment).
 */
export function validateReturnStockLineCoverage(lines: ReturnLineStockInput[]): void {
  const zeroQtyWithRoll = lines.find((l) => l.fabricRollId && l.quantity <= EPS);
  if (zeroQtyWithRoll) {
    throw Object.assign(new Error('لا يمكن ربط توب بكمية صفرية'), { code: 'VALIDATION' });
  }
  const hasStockLine = lines.some((l) => l.fabricRollId && l.quantity > EPS);
  if (!hasStockLine) return;
  const bad = lines.find((l) => l.quantity > EPS && !l.fabricRollId);
  if (bad) {
    throw Object.assign(
      new Error('عند ربط توب واحد أو أكثر يجب ربط كل البنود ذات الكمية بتوب لاستعادة المخزون بشكل صحيح'),
      { code: 'VALIDATION' },
    );
  }
}

/**
 * Apply inventory for a confirmed return (same DB transaction as GL posting).
 */
export async function applyReturnInvoiceInventory(
  client: PoolClient,
  input: {
    companyId: string;
    userId: string | null;
    returnInvoiceId: string;
    returnNo: string;
    returnType: 'SALES_RETURN' | 'PURCHASE_RETURN';
    lines: ReturnLineStockInput[];
  },
): Promise<{ linesForCogs: CogsLineForReturn[] }> {
  const linesForCogs: CogsLineForReturn[] = [];

  validateReturnStockLineCoverage(input.lines);

  for (const ln of input.lines) {
    if (!ln.fabricRollId || ln.quantity <= EPS) continue;
    let qtyM = round3(quantityToMeters(ln.quantity, ln.unit === 'kg' ? 'meter' : ln.unit)); // كمية التوب بالكيلو: تُعاد كما هي (توب الوزن)
    if (qtyM <= EPS) continue;

    const rr = await client.query<{
      id: string;
      length_m: string;
      status: string;
      unit_cost: string | null;
      barcode: string;
      entry_basis: string | null;
      actual_weight_kg: string | null;
      calculated_weight_kg: string | null;
      width_cm: string | null;
      gsm: string | null;
    }>(
      `SELECT id, length_m, status, unit_cost, barcode, entry_basis, actual_weight_kg, calculated_weight_kg, width_cm, gsm
         FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
      [ln.fabricRollId, input.companyId],
    );
    if (!rr.rows.length) {
      throw Object.assign(new Error('التوب غير موجود'), { code: 'NOT_FOUND' });
    }
    const roll = rr.rows[0];
    let origSoldM = 0;
    let origSoldWeightKg = 0;
    let histDensityKgPerM = 0;
    // كيلو من توب مُدخل بالطول (بيع كامل بالوزن): تُستعاد أمتار التوب تناسبياً مع الكيلوغرامات المرتجعة، لا كيلوغرامات كأمتار
    if (input.returnType === 'SALES_RETURN' && ln.originalSalesInvoiceLineId) {
      const o = await client.query<{ quantity: string; metadata: unknown; unit: string }>(
        `SELECT quantity, metadata, unit FROM sales_invoice_lines WHERE id=$1 AND company_id=$2`,
        [ln.originalSalesInvoiceLineId, input.companyId],
      );
      const meta = (typeof o.rows[0]?.metadata === 'string' ? JSON.parse(o.rows[0].metadata as string) : o.rows[0]?.metadata) as {
        weight?: number;
        weight_kg?: number;
        inventory?: {
          qty_sold_m?: number;
          prev_length_m?: number;
          prev_actual_weight_kg?: number;
          prev_calculated_weight_kg?: number;
          sold_weight_kg?: number;
        };
      } | null;
      origSoldM = Number(meta?.inventory?.qty_sold_m || (o.rows[0]?.unit !== 'kg' ? o.rows[0]?.quantity : 0) || 0);
      origSoldWeightKg = Number(meta?.inventory?.sold_weight_kg || meta?.weight_kg || meta?.weight || 0);
      const prevLen = Number(meta?.inventory?.prev_length_m || 0);
      const prevW = Number(meta?.inventory?.prev_actual_weight_kg || meta?.inventory?.prev_calculated_weight_kg || 0);
      if (prevLen > EPS && prevW > EPS) {
        histDensityKgPerM = prevW / prevLen;
      }
      if (ln.unit === 'kg' && roll.entry_basis !== 'WEIGHT') {
        const soldKg = Number(o.rows[0]?.quantity);
        if (!(origSoldM > EPS) || !(soldKg > EPS)) {
          throw Object.assign(new Error(`تعذّر تحديد الأمتار المباعة للتوب ${roll.barcode} من سطر الفاتورة الأصلي`), { code: 'VALIDATION' });
        }
        qtyM = round3((origSoldM * ln.quantity) / soldKg);
        origSoldWeightKg = soldKg;
      }
    }
    const curLen = Number(roll.length_m);
    const curActualW = roll.actual_weight_kg != null ? Number(roll.actual_weight_kg) : null;
    const curCalcW = roll.calculated_weight_kg != null ? Number(roll.calculated_weight_kg) : null;
    const curStatus = roll.status;
    const uc = roll.unit_cost != null ? Number(roll.unit_cost) : null;
    linesForCogs.push({ quantityMeters: qtyM, unitCostPerMeter: uc });

    // عند بيع التوب بالكامل (طول أو وزن حالي 0)، استخرج كثافة الوزن الفعلية من سجل الحركات التاريخي قبل السقوط إلى GSM النظري (DW1-03).
    if (!(origSoldM > EPS && origSoldWeightKg > EPS) && !(curLen > EPS && ((curActualW ?? 0) > EPS || (curCalcW ?? 0) > EPS)) && !(histDensityKgPerM > EPS)) {
      const mvHist = await client.query<{ len_d: string; w_d: string }>(
        `SELECT ABS(length_delta_m)::text AS len_d, ABS(weight_delta_kg)::text AS w_d
           FROM inventory_movements
          WHERE company_id = $1 AND roll_id = $2
            AND ABS(length_delta_m) > 0.0005 AND ABS(weight_delta_kg) > 0.0005
            AND movement_type IN ('SALE', 'PURCHASE_RECEIPT', 'OPENING', 'MANUAL_CREATE', 'INTERNAL_PRODUCTION')
          ORDER BY CASE WHEN movement_type = 'SALE' THEN 0 ELSE 1 END, created_at DESC
          LIMIT 1`,
        [input.companyId, ln.fabricRollId],
      );
      if (mvHist.rows.length) {
        const lD = Number(mvHist.rows[0].len_d);
        const wD = Number(mvHist.rows[0].w_d);
        if (lD > EPS && wD > EPS) histDensityKgPerM = wD / lD;
      }
    }

    // حساب الوزن التناسبي للكمية المرتجعة (N-0250: P0-09 / N-0258: DW1-03).
    const computeReturnWeightDelta = (): number => {
      if (ln.unit === 'kg' || roll.entry_basis === 'WEIGHT') return round3(ln.quantity);
      if (origSoldM > EPS && origSoldWeightKg > EPS) {
        return round3((origSoldWeightKg * qtyM) / origSoldM);
      }
      if (curLen > EPS && curActualW != null && curActualW > EPS) {
        return round3((curActualW * qtyM) / curLen);
      }
      if (curLen > EPS && curCalcW != null && curCalcW > EPS) {
        return round3((curCalcW * qtyM) / curLen);
      }
      if (histDensityKgPerM > EPS) {
        return round3(histDensityKgPerM * qtyM);
      }
      const widthM = roll.width_cm != null ? Number(roll.width_cm) / 100 : 0;
      const gsm = roll.gsm != null ? Number(roll.gsm) : 0;
      if (widthM > 0 && gsm > 0) {
        return round3((qtyM * widthM * gsm) / 1000);
      }
      return 0;
    };
    const weightDelta = computeReturnWeightDelta();

    if (input.returnType === 'SALES_RETURN') {
      if (curStatus !== 'SOLD' && curStatus !== 'AVAILABLE') {
        throw Object.assign(
          new Error(`التوب ${roll.barcode} غير قابل للإرجاع للمخزون (الحالة: ${curStatus})`),
          { code: 'INVALID_STOCK' },
        );
      }
      const newLen = round3(curLen + qtyM);
      const newStatus = curStatus === 'SOLD' ? (newLen > EPS ? 'AVAILABLE' : 'SOLD') : 'AVAILABLE';
      const newActualW = curStatus === 'SOLD' && curLen <= EPS
        ? (weightDelta > 0 ? weightDelta : curActualW)
        : (curActualW != null ? round3(curActualW + weightDelta) : (weightDelta > 0 ? weightDelta : null));
      const newCalcW = curStatus === 'SOLD' && curLen <= EPS
        ? (weightDelta > 0 ? weightDelta : curCalcW)
        : (curCalcW != null ? round3(curCalcW + weightDelta) : (weightDelta > 0 ? weightDelta : null));
      await client.query(
        `UPDATE fabric_rolls
            SET length_m=$3, status=$4, actual_weight_kg=$5, calculated_weight_kg=$6, updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [ln.fabricRollId, input.companyId, newLen, newStatus, newActualW, newCalcW],
      );
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, old_status, new_status,
           length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'RETURN',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          input.companyId,
          ln.fabricRollId,
          curStatus,
          newStatus,
          qtyM,
          weightDelta > 0 ? weightDelta : null,
          'RETURN_INVOICE',
          input.returnInvoiceId,
          input.returnNo,
          `مرتجع مبيعات — ${input.returnNo}`,
          input.userId,
        ],
      );
    } else {
      if (curStatus !== 'AVAILABLE') {
        const holder = curStatus === 'RESERVED' ? await getRollReservation(client, input.companyId, ln.fabricRollId) : null;
        throw purchaseReturnBlock(roll.barcode, curStatus, holder?.reference_no);
      }
      if (qtyM > curLen + EPS) {
        throw Object.assign(new Error(`كمية المرتجع أكبر من رصيد المتر على التوب ${roll.barcode}`), {
          code: 'INVALID_STOCK',
        });
      }
      const newLen = round3(Math.max(0, curLen - qtyM));
      const newStatus = newLen <= EPS ? 'INACTIVE' : curStatus;
      const newActualW = curActualW != null ? (newLen <= EPS ? 0 : round3(Math.max(0, curActualW - weightDelta))) : null;
      const newCalcW = curCalcW != null ? (newLen <= EPS ? 0 : round3(Math.max(0, curCalcW - weightDelta))) : null;
      await client.query(
        `UPDATE fabric_rolls
            SET length_m=$3, status=$4, actual_weight_kg=$5, calculated_weight_kg=$6, updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [ln.fabricRollId, input.companyId, newLen, newStatus, newActualW, newCalcW],
      );
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, old_status, new_status,
           length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          input.companyId,
          ln.fabricRollId,
          curStatus,
          newStatus,
          -qtyM,
          weightDelta > 0 ? -weightDelta : null,
          'RETURN_INVOICE',
          input.returnInvoiceId,
          input.returnNo,
          `مرتجع مشتريات — إخراج مخزون — ${input.returnNo}`,
          input.userId,
        ],
      );
    }
  }

  return { linesForCogs };
}

/** Undo inventory changes created for this return before reversing GL. */
export async function reverseReturnInvoiceInventory(
  client: PoolClient,
  input: { companyId: string; userId: string | null; returnInvoiceId: string; returnNo: string },
): Promise<void> {
  const dupRev = await client.query(
    `SELECT 1 FROM inventory_movements
     WHERE company_id=$1 AND reference_type='RETURN_INVOICE_REVERSAL' AND reference_id=$2
     LIMIT 1`,
    [input.companyId, input.returnInvoiceId],
  );
  if (dupRev.rows.length) return;

  const movements = await client.query<{
    roll_id: string;
    movement_type: string;
    old_status: string | null;
    length_delta_m: string | null;
  }>(
    `SELECT roll_id, movement_type, old_status, length_delta_m
     FROM inventory_movements
     WHERE company_id=$1 AND reference_type='RETURN_INVOICE' AND reference_id=$2
     ORDER BY created_at DESC`,
    [input.companyId, input.returnInvoiceId],
  );
  if (!movements.rows.length) return;

  for (const m of movements.rows) {
    const delta = Number(m.length_delta_m ?? 0);
    const rollId = m.roll_id;

    const r = await client.query<{ length_m: string; status: string }>(
      `SELECT length_m, status FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
      [rollId, input.companyId],
    );
    if (!r.rows.length) continue;
    const curLen = Number(r.rows[0].length_m);
    const curStatus = r.rows[0].status;

    let newLen: number;
    let restoreStatus: string;
    if (m.movement_type === 'RETURN' && delta > EPS) {
      newLen = round3(Math.max(0, curLen - delta));
      restoreStatus = m.old_status && m.old_status.length ? m.old_status : curStatus;
    } else if (m.movement_type === 'ADJUSTMENT' && delta < -EPS) {
      newLen = round3(curLen + Math.abs(delta));
      restoreStatus = m.old_status && m.old_status.length ? m.old_status : 'AVAILABLE';
    } else {
      continue;
    }

    const lenDelta = round3(newLen - curLen);

    await client.query(
      `UPDATE fabric_rolls SET length_m=$3, status=$4, updated_at=now() WHERE id=$1 AND company_id=$2`,
      [rollId, input.companyId, newLen, restoreStatus],
    );

    await client.query(
      `INSERT INTO inventory_movements (
         company_id, roll_id, movement_type, old_status, new_status,
         length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id
       ) VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,'RETURN_INVOICE_REVERSAL',$6,$7,$8,$9)`,
      [
        input.companyId,
        rollId,
        curStatus,
        restoreStatus,
        lenDelta,
        input.returnInvoiceId,
        input.returnNo,
        `عكس حركة مرتجع — ${input.returnNo}`,
        input.userId,
      ],
    );
  }
}
