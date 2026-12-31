import type { PoolClient } from 'pg';
import { quantityToMeters } from './salesInvoiceService.js';
import { purchaseReturnBlock } from './returnInvoiceEligibilityService.js';
import { getRollReservation } from './rollReservationService.js';
import { rollRestoreBlock } from './rollRestoreGuard.js';
import { isProductionCostPending } from './uncostedProductionService.js';
import { resolveCutForSalesLine } from './rollCutLinkHelper.js';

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

    // حماية إضافية على مستوى المخزون: سطر قص لا يُرجَع أبداً إلى التوب الأصلي — القطعة المقصوصة وحدها تُستعاد.
    let cutLink: Awaited<ReturnType<typeof resolveCutForSalesLine>> = null;
    if (input.returnType === 'SALES_RETURN' && ln.originalSalesInvoiceLineId) {
      cutLink = await resolveCutForSalesLine(client, input.companyId, ln.originalSalesInvoiceLineId);
      if (cutLink && String(ln.fabricRollId) === String(cutLink.originalRollId)) {
        throw Object.assign(
          new Error(
            `لا يمكن إرجاع كمية القص إلى التوب الأصلي (${cutLink.originalBarcode}) — يجب إرجاعها إلى القطعة المقصوصة (${cutLink.cutBarcode})`,
          ),
          { code: 'VALIDATION' },
        );
      }
      if (cutLink && String(ln.fabricRollId) !== String(cutLink.cutPieceRollId)) {
        throw Object.assign(
          new Error(`التوب المختار لا يطابق القطعة المقصوصة (${cutLink.cutBarcode})`),
          { code: 'VALIDATION' },
        );
      }
    }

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
      cut_from_roll_id: string | null;
    }>(
      `SELECT id, length_m, status, unit_cost, barcode, entry_basis, actual_weight_kg, calculated_weight_kg, width_cm, gsm, cut_from_roll_id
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
      origSoldM = Number(meta?.inventory?.qty_sold_m || (o.rows[0]?.unit !== 'kg' ? o.rows[0]?.quantity : 0) || cutLink?.cutLengthM || 0);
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
    const uc = roll.unit_cost != null && !(await isProductionCostPending(client, input.companyId, ln.fabricRollId)) ? Number(roll.unit_cost) : null;
    linesForCogs.push({ quantityMeters: qtyM, unitCostPerMeter: uc });

    // قطعة مقصوصة من قص مؤجّل/إرسالية: وزنها المتناسب محفوظ على سجل القطعة نفسها عند الإنشاء (حتى وهي SOLD وطولها 0)
    if (cutLink && !(origSoldWeightKg > EPS) && curStatus === 'SOLD' && curLen <= EPS) {
      const pieceWeight = (curActualW != null && curActualW > EPS ? curActualW : null)
        ?? (curCalcW != null && curCalcW > EPS ? curCalcW : null);
      if (pieceWeight != null && pieceWeight > EPS) {
        origSoldWeightKg = pieceWeight;
        if (!(origSoldM > EPS)) origSoldM = cutLink.cutLengthM;
      }
    }

    // قطعة مقصوصة: لا يجوز أن يتجاوز طولها بعد الإرجاع طول القص الأصلي
    if (cutLink && curLen + qtyM > cutLink.cutLengthM + EPS) {
      throw Object.assign(
        new Error(`كمية الإرجاع تتجاوز كمية القص (${cutLink.cutLengthM}) للقطعة ${roll.barcode}`),
        { code: 'VALIDATION' },
      );
    }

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
      // توب بلا وزن مسجّل وفيه كمية: لا يُكتب وزن الجزء المرتجع على أنه وزن التوب كله
      const newActualW = curStatus === 'SOLD' && curLen <= EPS
        ? (weightDelta > 0 ? weightDelta : curActualW)
        : (curActualW != null ? round3(curActualW + weightDelta) : null);
      const newCalcW = curStatus === 'SOLD' && curLen <= EPS
        ? (weightDelta > 0 && (curCalcW != null || curActualW == null) ? weightDelta : curCalcW)
        : (curCalcW != null ? round3(curCalcW + weightDelta) : null);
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
    weight_delta_kg: string | null;
  }>(
    `SELECT roll_id, movement_type, old_status, length_delta_m, weight_delta_kg
     FROM inventory_movements
     WHERE company_id=$1 AND reference_type='RETURN_INVOICE' AND reference_id=$2
     ORDER BY created_at DESC`,
    [input.companyId, input.returnInvoiceId],
  );
  if (!movements.rows.length) return;

  for (const m of movements.rows) {
    const delta = Number(m.length_delta_m ?? 0);
    const wDelta = m.weight_delta_kg != null ? Number(m.weight_delta_kg) : 0;
    const rollId = m.roll_id;

    const r = await client.query<{
      barcode: string;
      length_m: string;
      status: string;
      entry_basis: string | null;
      actual_weight_kg: string | null;
      calculated_weight_kg: string | null;
      cut_from_roll_id: string | null;
    }>(
      `SELECT barcode, length_m, status, entry_basis, actual_weight_kg, calculated_weight_kg, cut_from_roll_id
         FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
      [rollId, input.companyId],
    );
    if (!r.rows.length) continue;
    const roll = r.rows[0];
    const curLen = Number(roll.length_m);
    const curStatus = roll.status;
    const curActualW = roll.actual_weight_kg != null ? Number(roll.actual_weight_kg) : null;
    const curCalcW = roll.calculated_weight_kg != null ? Number(roll.calculated_weight_kg) : null;

    let newLen: number;
    let restoreStatus: string;
    let newActualW: number | null = curActualW;
    let newCalcW: number | null = curCalcW;
    let revWeightDelta: number | null = null;

    if ((m.movement_type === 'RETURN' && delta > EPS) || (m.movement_type === 'ADJUSTMENT' && delta < -EPS)) {
      // مرتجع شراء أفرغ التوب يتركه «غير فعّال»: هذه حالته الطبيعية، وليست تغييراً لاحقاً
      const emptiedByReturn = m.movement_type === 'ADJUSTMENT' && curStatus === 'INACTIVE' && curLen <= EPS;
      const blocked = await rollRestoreBlock(client, input.companyId, rollId, emptiedByReturn ? 'AVAILABLE' : curStatus, { type: 'RETURN_INVOICE', id: input.returnInvoiceId });
      if (blocked) {
        throw Object.assign(new Error(`لا يمكن إلغاء المرتجع ${input.returnNo}: التوب ${roll.barcode} ${blocked}`), { code: 'INVALID_STOCK' });
      }
    }

    if (m.movement_type === 'RETURN' && delta > EPS) {
      if (curLen + EPS < delta) {
        throw Object.assign(
          new Error(`لا يمكن إلغاء المرتجع ${input.returnNo}: الكمية الحالية للتوب ${roll.barcode} (${curLen}) أقل من الكمية المرتجعة (${delta})`),
          { code: 'INVALID_STOCK' },
        );
      }
      newLen = round3(Math.max(0, curLen - delta));
      restoreStatus = newLen > EPS ? 'AVAILABLE' : 'SOLD';

      if (newLen > EPS) {
        if (wDelta > EPS) {
          newActualW = curActualW != null ? round3(Math.max(0, curActualW - wDelta)) : curActualW;
          newCalcW = curCalcW != null ? round3(Math.max(0, curCalcW - wDelta)) : curCalcW;
          revWeightDelta = -wDelta;
        }
      } else if (roll.cut_from_roll_id && restoreStatus === 'SOLD') {
        // قطعة مقصوصة تعود إلى حالتها الأصلية SOLD/0 بعد إلغاء مرتجع من فاتورة القص نفسها: نستعيد وزن القطعة المقصوصة الكامل
        const cutQ = await client.query<{ cut_length_m: string }>(
          `SELECT rc.cut_length_m::text AS cut_length_m
             FROM fabric_roll_cuts rc
             JOIN return_invoices ri
               ON ri.company_id = rc.company_id
              AND ri.id = $3
              AND ri.original_sales_invoice_id = rc.sales_invoice_id
            WHERE rc.company_id = $1 AND rc.cut_piece_roll_id = $2
            ORDER BY rc.created_at DESC
            LIMIT 1`,
          [input.companyId, rollId, input.returnInvoiceId],
        );
        const cutLen = Number(cutQ.rows[0]?.cut_length_m ?? 0);
        if (cutLen > EPS && roll.entry_basis === 'WEIGHT') {
          newActualW = round3(cutLen);
          newCalcW = curCalcW != null ? round3(cutLen) : null;
        } else if (cutLen > EPS && wDelta > EPS) {
          const fullPieceWeight = round3((wDelta / delta) * cutLen);
          newActualW = curActualW != null ? fullPieceWeight : null;
          newCalcW = curCalcW != null ? fullPieceWeight : null;
        } else if (wDelta > EPS) {
          // مرتجع ملغى لفاتورة إعادة بيع لاحقة لقطعة مقصوصة: تصفير الوزن كالمبيعات العادية
          newActualW = curActualW != null ? 0 : null;
          newCalcW = curCalcW != null ? 0 : null;
        }
        revWeightDelta = wDelta > EPS ? -wDelta : null;
      } else {
        if (wDelta > EPS) {
          newActualW = curActualW != null ? 0 : null;
          newCalcW = curCalcW != null ? 0 : null;
          revWeightDelta = -wDelta;
        }
      }
    } else if (m.movement_type === 'ADJUSTMENT' && delta < -EPS) {
      newLen = round3(curLen + Math.abs(delta));
      restoreStatus = m.old_status && m.old_status.length ? m.old_status : 'AVAILABLE';
      const absW = Math.abs(wDelta);
      if (absW > EPS) {
        newActualW = curActualW != null ? round3(curActualW + absW) : null;
        newCalcW = curCalcW != null ? round3(curCalcW + absW) : null;
        revWeightDelta = absW;
      }
    } else {
      continue;
    }

    const lenDelta = round3(newLen - curLen);

    await client.query(
      `UPDATE fabric_rolls
          SET length_m=$3, status=$4, actual_weight_kg=$5, calculated_weight_kg=$6, updated_at=now()
        WHERE id=$1 AND company_id=$2`,
      [rollId, input.companyId, newLen, restoreStatus, newActualW, newCalcW],
    );

    await client.query(
      `INSERT INTO inventory_movements (
         company_id, roll_id, movement_type, old_status, new_status,
         length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
       ) VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,$6,'RETURN_INVOICE_REVERSAL',$7,$8,$9,$10)`,
      [
        input.companyId,
        rollId,
        curStatus,
        restoreStatus,
        lenDelta,
        revWeightDelta,
        input.returnInvoiceId,
        input.returnNo,
        `عكس حركة مرتجع — ${input.returnNo}`,
        input.userId,
      ],
    );
  }
}
