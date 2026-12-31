import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { checkCutPieceSafeToRestoreOnVoid } from './rollCutLinkHelper.js';
import type { PoolClient } from 'pg';
import { assertRollsInScope, type WarehouseScope } from './warehouseAccess.js';
import { z } from 'zod';
import { createSalesInvoice } from './salesInvoiceService.js';
import { assertNoQualityHold } from './externalJobQualityHold.js';
import { generateBarcode } from '../utils/rollHelpers.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { validateRollCut } from './rollCutMath.js';
import { copyLocationToInvoice, setDocumentDeliveryLocation } from './documentDeliveryLocation.js';

/**
 * TASK 009 (بشير): قص التوب والبيع المباشر — يعيد استخدام محرك البيع الجزئي الحالي دون بناء محرك جديد.
 *
 * وضعان (ملاحظة مدير بشير: التسعير صلاحية):
 *  أ) مسعَّر فوراً (لمن يملك صلاحية invoices.price): فاتورة بيع مؤكَّدة بسطر على التوب الأصلي بكمية القص —
 *     المحرك يخصم المتر مرة واحدة ويُبقي باركود الأصل ويسجّل حركة SALE.
 *  ب) حفظ بلا تسعير (لبروفايل المخزون، أو لمن اختار التأجيل): يُخصم المتر من التوب الأصلي فوراً بحركة CUT،
 *     ويُسجَّل القص PENDING بلا فاتورة؛ وتبقى «الفاتورة معلّقة» حتى يسعّرها المحاسب (priceRollCut) فتُنشأ فاتورة مؤكَّدة
 *     دون خصم ثانٍ (سطرها يحمل rollCutPrededucted فيتجاوز المحرك الخصم).
 * في الحالتين: "قطعة مقصوصة" = توب جديد بباركود جديد بحالة SOLD وطول 0 (قاعدة المحرك) للستيكر والتتبّع فقط،
 * وسجل قص fabric_roll_cuts. كل ذلك داخل معاملة واحدة يوفّرها المستدعي — ذرّية بالكامل.
 */

export const rollCutInputSchema = z.object({
  originalRollId: z.string().uuid(),
  cutLengthM: z.coerce.number().positive(),
  customerId: z.string().uuid(),
  /** سعر المتر — اختياري: غيابه (أو deferPricing) يعني حفظ القص بلا تسعير. */
  unitPrice: z.coerce.number().positive().optional(),
  unit: z.enum(['meter', 'yard', 'kg']).default('meter'),
  currencyCode: z.string().min(1).default('USD'),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
  invoiceDate: z.string().min(1).optional(),
  paidAmount: z.coerce.number().nonnegative().default(0),
  cashboxId: z.string().uuid().optional().nullable(),
  notes: z.string().optional().nullable(),
  /** من يملك التسعير قد يختار الحفظ بلا تسعير الآن. */
  deferPricing: z.boolean().optional().default(false),
});

export type RollCutInput = z.infer<typeof rollCutInputSchema>;

export type RollCutResult = {
  pricingStatus: 'PRICED' | 'PENDING';
  /** null عند القص المعلّق (لا فاتورة قبل التسعير). */
  invoice: { id: string; invoiceNo: string } | null;
  originalRoll: { id: string; barcode: string; remainingLengthM: number };
  cutPiece: { id: string; barcode: string; lengthM: number };
  cutLogId: string;
};

type OriginalRollRow = {
  id: string;
  barcode: string;
  item_id: string;
  color_id: string | null;
  variant_id: string | null;
  warehouse_id: string;
  location_id: string | null;
  length_m: string;
  width_cm: string | null;
  gsm: string | null;
  actual_weight_kg: string | null;
  calculated_weight_kg: string | null;
  unit_cost: string | null;
  currency_code: string | null;
  status: string;
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function splitCutWeight(totalWeight: string | null, originalLength: number, cutLength: number): { piece: number | null; remaining: number | null } {
  if (totalWeight == null || totalWeight === '') return { piece: null, remaining: null };
  const w = Number(totalWeight);
  if (!Number.isFinite(w) || w <= 0 || originalLength <= 0) return { piece: null, remaining: null };
  const piece = cutLength >= originalLength ? round3(w) : round3((w * cutLength) / originalLength);
  const remaining = round3(Math.max(0, w - piece));
  return { piece, remaining };
}

function err(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** ينشئ توب «القطعة المقصوصة»: SOLD وطوله 0 (قاعدة المحرك للتوب المباع)، مربوطاً بالأصل مع وزنه المتناسب (N-0250: QA06-04). */
async function insertCutPieceRoll(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  roll: OriginalRollRow,
  note: string,
  pieceActualWeightKg: number | null = null,
  pieceCalcWeightKg: number | null = null,
): Promise<{ id: string; barcode: string }> {
  const cutBarcode = await generateBarcode(client, companyId);
  const res = await client.query<{ id: string; barcode: string }>(
    `INSERT INTO fabric_rolls
       (company_id, barcode, item_id, color_id, variant_id, warehouse_id, location_id,
        length_m, width_cm, gsm, actual_weight_kg, calculated_weight_kg, unit_cost, currency_code, status, cut_from_roll_id,
        notes, created_by_user_id, entry_basis)
     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,$11,$12,$13,'SOLD',$14,$15,$16,$17)
     RETURNING id, barcode`,
    [
      companyId,
      cutBarcode,
      roll.item_id,
      roll.color_id,
      roll.variant_id,
      roll.warehouse_id,
      roll.location_id,
      roll.width_cm,
      roll.gsm,
      pieceActualWeightKg,
      pieceCalcWeightKg,
      roll.unit_cost,
      roll.currency_code,
      roll.id,
      note,
      userId,
      (roll as { entry_basis?: string }).entry_basis === 'WEIGHT' ? 'WEIGHT' : 'LENGTH',
    ],
  );
  return res.rows[0];
}

export async function cutAndSellRoll(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rawInput: unknown,
  opts: { canPrice?: boolean; warehouseScope?: string[] | null; dispatch?: { id: string; no: string } } = {},
): Promise<RollCutResult> {
  const canPrice = opts.canPrice !== false;
  const parsed = rollCutInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات قص التوب غير صالحة'), {
      code: 'VALIDATION',
      details: parsed.error.flatten(),
    });
  }
  const d = parsed.data;

  // من لا يملك صلاحية التسعير: يُتجاهل أي سعر/دفعة/صندوق يصله ويُحفَظ القص معلّقاً — تُفرَض الصلاحية هنا بالخادم لا بالواجهة.
  const priceNow = canPrice && !d.deferPricing;
  if (priceNow && d.unitPrice === undefined) {
    throw err('أدخل سعر المتر، أو احفظ القص بلا تسعير', 'VALIDATION');
  }

  // قفل التوب الأصلي أولاً لمنع أي بيع/قص متزامن عليه.
  const rollRes = await client.query<OriginalRollRow>(
    `SELECT id, barcode, item_id, color_id, variant_id, warehouse_id, location_id,
            length_m, width_cm, gsm, actual_weight_kg, calculated_weight_kg, unit_cost, currency_code, status, entry_basis
       FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [d.originalRollId, companyId],
  );
  if (!rollRes.rows.length) throw err('التوب غير موجود', 'NOT_FOUND');
  const roll = rollRes.rows[0];
  const isWeightRoll = (roll as { entry_basis?: string }).entry_basis === 'WEIGHT';
  // التوب بالكيلو يُقصّ بالكيلو فقط، والتوب بالمتر لا يُقصّ بالكيلو (وحدتان منفصلتان بلا تحويل)
  if (isWeightRoll && d.unit !== 'kg') throw err('هذا التوب مُدخل بالوزن (كيلو) — يُقصّ ويُباع بالكيلو فقط (اختر وحدة الكيلو)', 'VALIDATION');
  if (!isWeightRoll && d.unit === 'kg') throw err('هذا التوب مُدخل بالمتر — لا يُقصّ بالكيلو. غيّر وحدته أولاً من «تغيير وحدة التوب».', 'VALIDATION');
  if (opts.warehouseScope && !opts.warehouseScope.includes(String(roll.warehouse_id).toLowerCase())) {
    throw err('هذا المستودع غير مخصّص لحسابك', 'VALIDATION');
  }

  const check = validateRollCut({
    currentLengthM: Number(roll.length_m),
    cutLengthM: d.cutLengthM,
    status: roll.status,
  });
  if (!check.ok) throw err(check.message, 'VALIDATION');

  const lengthBefore = round2(Number(roll.length_m));
  const actualSplit = splitCutWeight(roll.actual_weight_kg, lengthBefore, d.cutLengthM);
  const calcSplit = splitCutWeight(roll.calculated_weight_kg, lengthBefore, d.cutLengthM);

  // ───────────────────────── حفظ بلا تسعير (المخزون يُخصم الآن، والفاتورة معلّقة) ─────────────────────────
  if (!priceNow) {
    // نفس صرامة المحرك: توب محجوز لمسودة بيع أخرى أو محجوز جودة لا يُقصّ.
    if (roll.status === 'RESERVED') throw err('الثوب محجوز لفاتورة مسودة — لا يمكن قصّه الآن', 'INVALID_STOCK');
    await assertNoQualityHold(client, companyId, roll.id);

    const piece = await insertCutPieceRoll(
      client,
      companyId,
      userId,
      roll,
      `قطعة مقصوصة من التوب ${roll.barcode} — بانتظار التسعير`,
      actualSplit.piece,
      calcSplit.piece,
    );
    const log = await client.query<{ id: string }>(
      `INSERT INTO fabric_roll_cuts
         (company_id, original_roll_id, cut_piece_roll_id, sales_invoice_id, sales_invoice_no, pricing_status,
          customer_id, original_barcode, cut_barcode, cut_length_m,
          original_length_before_m, original_length_after_m, notes, created_by_user_id, dispatch_id)
       VALUES ($1,$2,$3,NULL,NULL,'PENDING',$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id`,
      [
        companyId,
        roll.id,
        piece.id,
        d.customerId,
        roll.barcode,
        piece.barcode,
        d.cutLengthM,
        lengthBefore,
        check.remainingLengthM,
        d.notes ?? null,
        userId,
        opts.dispatch?.id ?? null,
      ],
    );
    const cutId = log.rows[0].id;
    const newStatus = check.fullRoll ? 'SOLD' : 'AVAILABLE';

    await client.query(
      `UPDATE fabric_rolls
          SET length_m=$3, status=$4,
              actual_weight_kg=COALESCE($5, actual_weight_kg),
              calculated_weight_kg=COALESCE($6, calculated_weight_kg),
              updated_at=now()
        WHERE id=$1 AND company_id=$2`,
      [
        roll.id,
        companyId,
        check.remainingLengthM,
        newStatus,
        actualSplit.remaining,
        calcSplit.remaining,
      ],
    );
    // خصم المتر من الأصل (delta سالب = مباع، تقرؤه تقارير المباع) وحركة تتبّع للقطعة (delta=0).
    await client.query(
      `INSERT INTO inventory_movements
         (company_id, roll_id, movement_type, old_status, new_status, length_delta_m,
          reference_type, reference_id, reference_no, notes, created_by_user_id)
       VALUES ($1,$2,'CUT',$3,$4,$5,'ROLL_CUT',$6,$7,$8,$9)`,
      [companyId, roll.id, roll.status, newStatus, -d.cutLengthM, cutId, opts.dispatch?.no ?? piece.barcode, `قص ${d.cutLengthM} م — ${opts.dispatch ? `إرسالية قص ${opts.dispatch.no} — ` : ''}بانتظار التسعير`, userId],
    );
    await client.query(
      `INSERT INTO inventory_movements
         (company_id, roll_id, movement_type, old_status, new_status, length_delta_m,
          reference_type, reference_id, reference_no, notes, created_by_user_id)
       VALUES ($1,$2,'CUT',NULL,'SOLD',0,'ROLL_CUT',$3,$4,$5,$6)`,
      [companyId, piece.id, cutId, roll.barcode, `قطعة مقصوصة من ${roll.barcode} بطول ${d.cutLengthM} م`, userId],
    );

    return {
      pricingStatus: 'PENDING',
      invoice: null,
      originalRoll: { id: roll.id, barcode: roll.barcode, remainingLengthM: check.remainingLengthM },
      cutPiece: { id: piece.id, barcode: piece.barcode, lengthM: d.cutLengthM },
      cutLogId: cutId,
    };
  }

  // ───────────────────────── مسعَّر فوراً (المسار الأصلي كما هو) ─────────────────────────
  const unitPrice = d.unitPrice as number;
  const lineTotal = round2(d.cutLengthM * unitPrice);

  // (1) فاتورة بيع مؤكَّدة على التوب الأصلي بكمية القص — محرك البيع الجزئي
  //     الحالي يخصم المتر مرة واحدة ويُبقي باركود الأصل ويسجّل حركة SALE.
  const invoice = await createSalesInvoice(client, companyId, userId, {
    invoiceNo: 'AUTO',
    invoiceDate: (d.invoiceDate ?? new Date().toISOString()).slice(0, 10),
    customerId: d.customerId,
    warehouseId: roll.warehouse_id,
    currencyCode: d.currencyCode,
    exchangeRateToUsd: d.exchangeRateToUsd,
    notes: d.notes ?? null,
    subtotal: lineTotal,
    discountTotal: 0,
    taxTotal: 0,
    totalAmount: lineTotal,
    paidAmount: d.paidAmount,
    remainingAmount: round2(Math.max(0, lineTotal - d.paidAmount)),
    paymentStatus: d.paidAmount <= 0 ? 'unpaid' : d.paidAmount >= lineTotal ? 'paid' : 'partial',
    lines: [
      {
        fabricRollId: roll.id,
        fabricItemId: roll.item_id,
        variantId: roll.variant_id,
        warehouseId: roll.warehouse_id,
        description: 'قص توب',
        quantity: d.cutLengthM,
        unit: d.unit,
        ...(d.unit === 'kg' ? { commodityType: 'FABRIC' as const } : {}),
        unitPrice,
        lineDiscount: 0,
        lineTax: 0,
        lineTotal,
      },
    ],
    confirm: true,
    cashboxId: d.cashboxId ?? null,
  });

  // (2) القطعة المقصوصة: توب جديد بباركود جديد SOLD وطوله 0 مربوط بالأصل — للستيكر والتتبّع فقط مع وزنها المتناسب (N-0250: QA06-04).
  const piece = await insertCutPieceRoll(
    client,
    companyId,
    userId,
    roll,
    `قطعة مقصوصة من التوب ${roll.barcode} — فاتورة ${invoice.invoiceNo}`,
    actualSplit.piece,
    calcSplit.piece,
  );
  if (actualSplit.remaining != null || calcSplit.remaining != null) {
    await client.query(
      `UPDATE fabric_rolls
          SET actual_weight_kg=COALESCE($3, actual_weight_kg),
              calculated_weight_kg=COALESCE($4, calculated_weight_kg),
              updated_at=now()
        WHERE id=$1 AND company_id=$2`,
      [roll.id, companyId, actualSplit.remaining, calcSplit.remaining],
    );
  }

  await client.query(
    `INSERT INTO inventory_movements
       (company_id, roll_id, movement_type, old_status, new_status, length_delta_m,
        reference_type, reference_id, reference_no, notes, created_by_user_id)
     VALUES ($1,$2,'CUT',NULL,'SOLD',$3,'SALES_INVOICE',$4,$5,$6,$7)`,
    [
      companyId,
      piece.id,
      // حركة تتبّع فقط (delta = 0): الخصم الفعلي سُجّل مرة واحدة بحركة SALE على التوب الأصلي، وأي delta
      // موجب هنا كان سيُقرأ بتقرير الأمتار المستلمة (positive_length_m) كإدخال مخزون وهمي.
      0,
      invoice.id,
      invoice.invoiceNo,
      `قطعة مقصوصة من ${roll.barcode} بطول ${d.cutLengthM} م`,
      userId,
    ],
  );

  // (3) سجل القص — القيد الفريد على الفاتورة يضمن عدم تكرار العملية.
  const cutLogRes = await client.query<{ id: string }>(
    `INSERT INTO fabric_roll_cuts
       (company_id, original_roll_id, cut_piece_roll_id, sales_invoice_id, sales_invoice_no, pricing_status,
        customer_id, original_barcode, cut_barcode, cut_length_m,
        original_length_before_m, original_length_after_m, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,'PRICED',$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id`,
    [
      companyId,
      roll.id,
      piece.id,
      invoice.id,
      invoice.invoiceNo,
      d.customerId,
      roll.barcode,
      piece.barcode,
      d.cutLengthM,
      lengthBefore,
      check.remainingLengthM,
      d.notes ?? null,
      userId,
    ],
  );

  return {
    pricingStatus: 'PRICED',
    invoice: { id: invoice.id, invoiceNo: invoice.invoiceNo },
    originalRoll: { id: roll.id, barcode: roll.barcode, remainingLengthM: check.remainingLengthM },
    cutPiece: { id: piece.id, barcode: piece.barcode, lengthM: d.cutLengthM },
    cutLogId: cutLogRes.rows[0].id,
  };
}

// ───────────────────────── إرسالية قص: عدة خامات لنفس الزبون ─────────────────────────

export const rollCutBatchSchema = z.object({
  customerId: z.string().uuid(),
  cuts: z.array(z.object({
    originalRollId: z.string().uuid(),
    cutLengthM: z.coerce.number().positive(),
  })).min(1).max(50),
  currencyCode: z.string().min(1).default('USD'),
  notes: z.string().optional().nullable(),
  deliveryLocationId: z.string().uuid().optional().nullable(),
});

/**
 * ينشئ «إرسالية قص» واحدة لعدة أتواب/خامات لنفس الزبون في معاملة ذرّية: إن فشلت أي قصة تُلغى الإرسالية كلها.
 * كل قصة تمرّ بـ cutAndSellRoll نفسه (قص معلّق بلا تسعير: المتر يُخصم الآن وحركة CUT مرجعها رقم الإرسالية)،
 * ويجري التسعير لاحقاً من داخل الإرسالية بفاتورة بيع واحدة (priceCutDispatch).
 */
export async function cutAndSellBatch(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rawInput: unknown,
  opts: { canPrice?: boolean; warehouseScope?: string[] | null } = {},
): Promise<{ dispatch: { id: string; dispatchNo: string }; results: RollCutResult[] }> {
  const parsed = rollCutBatchSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات إرسالية القص غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  const d = parsed.data;
  const dispatchNo = await generateSequentialDocumentNo(client, companyId, 'CUT_DISPATCH');
  const firstRoll = await client.query<{ warehouse_id: string }>(
    'SELECT warehouse_id FROM fabric_rolls WHERE id=$1 AND company_id=$2',
    [d.cuts[0].originalRollId, companyId],
  );
  const ins = await client.query<{ id: string }>(
    `INSERT INTO roll_cut_dispatches (company_id, dispatch_no, customer_id, warehouse_id, currency_code, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, dispatchNo, d.customerId, firstRoll.rows[0]?.warehouse_id ?? null, d.currencyCode, d.notes ?? null, userId],
  );
  const dispatch = { id: ins.rows[0].id, no: dispatchNo };
  if (d.deliveryLocationId) await setDocumentDeliveryLocation(client, companyId, 'cutDispatch', dispatch.id, d.deliveryLocationId);
  const results: RollCutResult[] = [];
  for (let i = 0; i < d.cuts.length; i++) {
    const c = d.cuts[i];
    try {
      const basis = (await client.query<{ entry_basis: string | null }>('SELECT entry_basis FROM fabric_rolls WHERE id=$1 AND company_id=$2', [c.originalRollId, companyId])).rows[0]?.entry_basis;
      results.push(await cutAndSellRoll(client, companyId, userId, {
        originalRollId: c.originalRollId,
        cutLengthM: c.cutLengthM,
        unit: basis === 'WEIGHT' ? 'kg' : 'meter',
        customerId: d.customerId,
        deferPricing: true,
        currencyCode: d.currencyCode,
        paidAmount: 0,
        notes: d.notes ?? null,
      }, { ...opts, dispatch }));
    } catch (e) {
      const ex = e as { message?: string; code?: string };
      throw Object.assign(new Error(`القصة رقم ${i + 1}: ${ex.message ?? 'فشل القص'}`), { code: ex.code ?? 'VALIDATION' });
    }
  }
  return { dispatch: { id: dispatch.id, dispatchNo }, results };
}

export type CutDispatchLine = {
  cutId: string;
  originalRollId: string;
  cutPieceRollId: string;
  originalBarcode: string;
  cutBarcode: string;
  cutLengthM: number;
  remainingLengthM: number;
  itemId: string;
  itemName: string | null;
  materialCode: string | null;
  colorId: string | null;
  colorName: string | null;
  colorCode: string | null;
  lotNo: string | null;
  warehouseName: string | null;
  /** كمية توب الوزن بالكيلو وإن كان العمود cut_length_m. */
  unit: 'kg' | 'meter';
  pricingStatus: 'PENDING' | 'PRICED' | 'CANCELLED';
  cancelReason?: string | null;
};

export type CutDispatchDetail = {
  id: string;
  dispatchNo: string;
  status: 'UNPRICED' | 'PRICED' | 'CANCELLED';
  createdAt: string;
  pricedAt: string | null;
  customerId: string;
  customerName: string | null;
  warehouseName: string | null;
  currencyCode: string;
  notes: string | null;
  salesInvoiceId: string | null;
  salesInvoiceNo: string | null;
  createdBy: string | null;
  deliveryLocation: { id: string; name: string; url: string } | null;
  lines: CutDispatchLine[];
  /** قصات أُلغيت قبل التسعير: للعلم فقط، خارج المجاميع والطباعة والتسعير. */
  cancelledLines: CutDispatchLine[];
  /** سعر المتر لكل مجموعة (خامة+لون) بعد التسعير — من سطور الفاتورة. */
  groupPrices: Array<{ itemId: string; colorId: string | null; unit: 'meter' | 'kg'; unitPrice: number }>;
};

const DISPATCH_LINES_SQL = `
  SELECT rc.id AS cut_id, rc.original_roll_id, rc.cut_piece_roll_id, rc.original_barcode, rc.cut_barcode,
         rc.cut_length_m::float AS cut_length_m, rc.original_length_after_m::float AS remaining_m, rc.pricing_status, rc.cancel_reason, fr.entry_basis,
         fr.item_id, fi.name AS item_name, ${commercialItemCodeSql('fi')} AS material_code,
         fr.color_id, fc.name_ar AS color_name, fc.color_code,
         COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END) AS lot_no,
         w.name AS warehouse_name
    FROM fabric_roll_cuts rc
    JOIN fabric_rolls fr ON fr.id = rc.original_roll_id AND fr.company_id = rc.company_id
    LEFT JOIN fabric_items fi ON fi.id = fr.item_id
    LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
    LEFT JOIN warehouses w ON w.id = fr.warehouse_id
   WHERE rc.company_id = $1 AND rc.dispatch_id = $2
   ORDER BY rc.created_at, rc.id`;

export async function getCutDispatch(client: PoolClient, companyId: string, id: string): Promise<CutDispatchDetail> {
  const h = await client.query<Record<string, unknown>>(
    `SELECT d.id, d.dispatch_no, d.status, d.created_at, d.priced_at, d.customer_id, c.name AS customer_name, w.name AS warehouse_name,
            d.currency_code, d.notes, d.sales_invoice_id, d.sales_invoice_no, d.delivery_location_id, d.delivery_location_name, d.delivery_location_url, COALESCE(u.full_name, u.username) AS created_by
       FROM roll_cut_dispatches d
       LEFT JOIN customers c ON c.id = d.customer_id
       LEFT JOIN warehouses w ON w.id = d.warehouse_id
       LEFT JOIN users u ON u.id = d.created_by_user_id
      WHERE d.id = $1 AND d.company_id = $2`,
    [id, companyId],
  );
  if (!h.rows.length) throw err('الإرسالية غير موجودة', 'NOT_FOUND');
  const r = h.rows[0];
  const allLines = (await client.query<Record<string, unknown>>(DISPATCH_LINES_SQL, [companyId, id])).rows.map((x): CutDispatchLine => ({
    cutId: String(x.cut_id), originalRollId: String(x.original_roll_id), cutPieceRollId: String(x.cut_piece_roll_id),
    originalBarcode: String(x.original_barcode), cutBarcode: String(x.cut_barcode), cutLengthM: Number(x.cut_length_m), remainingLengthM: Number(x.remaining_m),
    itemId: String(x.item_id), itemName: (x.item_name as string | null) ?? null, materialCode: (x.material_code as string | null) ?? null,
    colorId: (x.color_id as string | null) ?? null, colorName: (x.color_name as string | null) ?? null, colorCode: (x.color_code as string | null) ?? null,
    lotNo: (x.lot_no as string | null) ?? null, warehouseName: (x.warehouse_name as string | null) ?? null,
    unit: x.entry_basis === 'WEIGHT' ? 'kg' : 'meter', pricingStatus: x.pricing_status as CutDispatchLine['pricingStatus'], cancelReason: (x.cancel_reason as string | null) ?? null,
  }));
  const lines = allLines.filter((l) => l.pricingStatus !== 'CANCELLED');
  const cancelledLines = allLines.filter((l) => l.pricingStatus === 'CANCELLED');
  let groupPrices: CutDispatchDetail['groupPrices'] = [];
  if (r.sales_invoice_id) {
    const gp = await client.query<{ item_id: string; color_id: string | null; by_kg: boolean; unit_price: string }>(
      `SELECT fr.item_id, fr.color_id, fr.entry_basis IS NOT DISTINCT FROM 'WEIGHT' AS by_kg, MAX(sil.unit_price)::text AS unit_price
         FROM sales_invoice_lines sil
         JOIN fabric_roll_cuts rc ON rc.id = (sil.metadata->'rollCutPrededucted'->>'cutId')::uuid AND rc.company_id = sil.company_id
         JOIN fabric_rolls fr ON fr.id = rc.original_roll_id AND fr.company_id = rc.company_id
        WHERE sil.company_id = $1 AND sil.invoice_id = $2
        GROUP BY 1, 2, 3`,
      [companyId, r.sales_invoice_id],
    );
    groupPrices = gp.rows.map((x) => ({ itemId: x.item_id, colorId: x.color_id, unit: x.by_kg ? 'kg' : 'meter', unitPrice: Number(x.unit_price) }));
  }
  return {
    id: String(r.id), dispatchNo: String(r.dispatch_no), status: r.status as CutDispatchDetail['status'],
    createdAt: new Date(r.created_at as string).toISOString(), pricedAt: r.priced_at ? new Date(r.priced_at as string).toISOString() : null,
    customerId: String(r.customer_id), customerName: (r.customer_name as string | null) ?? null, warehouseName: (r.warehouse_name as string | null) ?? null,
    currencyCode: String(r.currency_code), notes: (r.notes as string | null) ?? null,
    salesInvoiceId: (r.sales_invoice_id as string | null) ?? null, salesInvoiceNo: (r.sales_invoice_no as string | null) ?? null,
    createdBy: (r.created_by as string | null) ?? null, lines, cancelledLines, groupPrices,
    deliveryLocation: r.delivery_location_id ? { id: String(r.delivery_location_id), name: String(r.delivery_location_name ?? ''), url: String(r.delivery_location_url ?? '') } : null,
  };
}

export type CutDispatchListRow = {
  id: string; dispatchNo: string; status: 'UNPRICED' | 'PRICED' | 'CANCELLED'; createdAt: string; customerName: string | null;
  rolls: number; totalMeters: number; totalKg: number; salesInvoiceNo: string | null; currencyCode: string;
};

export async function listCutDispatches(client: PoolClient, companyId: string, opts: { search?: string; limit?: number; sort?: string } = {}): Promise<CutDispatchListRow[]> {
  const params: unknown[] = [companyId];
  let where = 'd.company_id = $1';
  if (opts.search?.trim()) {
    params.push(`%${opts.search.trim()}%`);
    where += ` AND (d.dispatch_no ILIKE $${params.length} OR COALESCE(d.sales_invoice_no,'') ILIKE $${params.length} OR COALESCE(c.name,'') ILIKE $${params.length})`;
  }
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  const res = await client.query<Record<string, unknown>>(
    `SELECT d.id, d.dispatch_no, d.status, d.created_at, c.name AS customer_name, d.sales_invoice_no, d.currency_code,
            COUNT(rc.id)::int AS rolls, COALESCE(SUM(rc.cut_length_m) FILTER (WHERE fr.entry_basis IS DISTINCT FROM 'WEIGHT'), 0)::float AS total_m,
            COALESCE(SUM(rc.cut_length_m) FILTER (WHERE fr.entry_basis = 'WEIGHT'), 0)::float AS total_kg
       FROM roll_cut_dispatches d
       LEFT JOIN customers c ON c.id = d.customer_id
       LEFT JOIN fabric_roll_cuts rc ON rc.dispatch_id = d.id AND rc.company_id = d.company_id AND rc.pricing_status <> 'CANCELLED'
       LEFT JOIN fabric_rolls fr ON fr.id = rc.original_roll_id AND fr.company_id = rc.company_id
      WHERE ${where}
      GROUP BY d.id, c.name
      ORDER BY d.created_at ${opts.sort === 'asc' ? 'ASC' : 'DESC'}, d.dispatch_no
      LIMIT ${limit}`,
    params,
  );
  return res.rows.map((r) => ({
    id: String(r.id), dispatchNo: String(r.dispatch_no), status: r.status as CutDispatchDetail['status'], createdAt: new Date(r.created_at as string).toISOString(),
    customerName: (r.customer_name as string | null) ?? null, rolls: Number(r.rolls), totalMeters: Number(r.total_m), totalKg: Number(r.total_kg),
    salesInvoiceNo: (r.sales_invoice_no as string | null) ?? null, currencyCode: String(r.currency_code),
  }));
}

export const priceCutDispatchSchema = z.object({
  dispatchId: z.string().uuid(),
  /** سعر الوحدة لكل مجموعة (خامة + لون + وحدة) — كفاتورة البيع. مجموعة بلا وحدة تسري على المتر والكيلو. */
  groups: z.array(z.object({
    itemId: z.string().uuid(),
    colorId: z.string().uuid().nullable().optional(),
    unit: z.enum(['meter', 'kg']).optional(),
    unitPrice: z.coerce.number().positive(),
  })).min(1),
  currencyCode: z.string().min(1).optional(),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
  invoiceDate: z.string().min(1).optional(),
  notes: z.string().optional().nullable(),
});

/**
 * يسعّر إرسالية القص من داخلها: فاتورة بيع مؤكدة واحدة بسطر لكل قصة (السعر بحسب مجموعة الخامة+اللون+الوحدة)،
 * بنفس آلية التسعير المؤجَّل للقص الفردي (rollCutPrededucted: المتر خُصم عند القص فلا خصم ثانٍ).
 * ترفض إن لم تكن الإرسالية UNPRICED أو إن كانت مجموعة بلا سعر.
 */
export async function priceCutDispatch(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rawInput: unknown,
): Promise<{ dispatchId: string; invoice: { id: string; invoiceNo: string } }> {
  const parsed = priceCutDispatchSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات تسعير الإرسالية غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  const d = parsed.data;
  const dres = await client.query<{ id: string; status: string; customer_id: string; warehouse_id: string | null; currency_code: string; notes: string | null; dispatch_no: string }>(
    'SELECT id, status, customer_id, warehouse_id, currency_code, notes, dispatch_no FROM roll_cut_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE',
    [d.dispatchId, companyId],
  );
  if (!dres.rows.length) throw err('الإرسالية غير موجودة', 'NOT_FOUND');
  const disp = dres.rows[0];
  if (disp.status === 'CANCELLED') throw err('هذه الإرسالية ملغاة', 'VALIDATION');
  if (disp.status !== 'UNPRICED') throw err('هذه الإرسالية مسعَّرة مسبقاً', 'VALIDATION');

  const cuts = await client.query<{ id: string; original_roll_id: string; cut_piece_roll_id: string; cut_length_m: string; item_id: string; color_id: string | null; variant_id: string | null; warehouse_id: string; pricing_status: string; entry_basis: string | null }>(
    `SELECT rc.id, rc.original_roll_id, rc.cut_piece_roll_id, rc.cut_length_m, fr.item_id, fr.color_id, fr.variant_id, fr.warehouse_id, rc.pricing_status, fr.entry_basis
       FROM fabric_roll_cuts rc
       JOIN fabric_rolls fr ON fr.id = rc.original_roll_id AND fr.company_id = rc.company_id
      WHERE rc.company_id=$1 AND rc.dispatch_id=$2 AND rc.pricing_status <> 'CANCELLED'
      ORDER BY rc.created_at, rc.id
      FOR UPDATE OF rc`,
    [companyId, d.dispatchId],
  );
  if (!cuts.rows.length) throw err('لا قصات في هذه الإرسالية', 'VALIDATION');
  if (cuts.rows.some((c) => c.pricing_status !== 'PENDING')) throw err('إحدى قصات الإرسالية مسعَّرة مسبقاً', 'VALIDATION');

  const priceOf = new Map(d.groups.map((g) => [`${g.itemId}|${g.colorId ?? ''}|${g.unit ?? ''}`, g.unitPrice]));
  const lines = cuts.rows.map((c) => {
    const group = `${c.item_id}|${c.color_id ?? ''}|`;
    const unitPrice = priceOf.get(group + (c.entry_basis === 'WEIGHT' ? 'kg' : 'meter')) ?? priceOf.get(group);
    if (!unitPrice) throw err('أدخل سعراً لكل مجموعة (خامة ولون ووحدة) في الإرسالية', 'VALIDATION');
    const qtyM = Number(c.cut_length_m);
    const lineTotal = round2(qtyM * unitPrice);
    return {
      fabricItemId: c.item_id,
      variantId: c.variant_id,
      warehouseId: c.warehouse_id,
      description: `قص توب — إرسالية ${disp.dispatch_no}`,
      quantity: qtyM,
      unit: (c.entry_basis === 'WEIGHT' ? 'kg' : 'meter') as 'kg' | 'meter',
      ...(c.entry_basis === 'WEIGHT' ? { commodityType: 'FABRIC' as const } : {}),
      unitPrice,
      lineDiscount: 0,
      lineTax: 0,
      lineTotal,
      metadata: { rollCutPrededucted: { cutId: c.id, originalRollId: c.original_roll_id, cutRollId: c.cut_piece_roll_id, qtyM } },
    };
  });
  const subtotal = round2(lines.reduce((a, l) => a + l.lineTotal, 0));
  const currencyCode = d.currencyCode ?? disp.currency_code;

  const invoice = await createSalesInvoice(client, companyId, userId, {
    invoiceNo: 'AUTO',
    invoiceDate: (d.invoiceDate ?? new Date().toISOString()).slice(0, 10),
    customerId: disp.customer_id,
    warehouseId: disp.warehouse_id ?? cuts.rows[0].warehouse_id,
    currencyCode,
    exchangeRateToUsd: d.exchangeRateToUsd,
    notes: [`إرسالية قص ${disp.dispatch_no}`, d.notes ?? disp.notes].filter(Boolean).join(' — '),
    subtotal,
    discountTotal: 0,
    taxTotal: 0,
    totalAmount: subtotal,
    paidAmount: 0,
    remainingAmount: subtotal,
    paymentStatus: 'unpaid',
    lines,
    confirm: true,
    cashboxId: null,
  });

  await client.query(
    `UPDATE fabric_roll_cuts SET pricing_status='PRICED', sales_invoice_id=$3, sales_invoice_no=$4
      WHERE company_id=$1 AND dispatch_id=$2 AND pricing_status <> 'CANCELLED'`,
    [companyId, d.dispatchId, invoice.id, invoice.invoiceNo],
  );
  await copyLocationToInvoice(client, companyId, 'cutDispatch', d.dispatchId, invoice.id);
  await client.query(
    `UPDATE roll_cut_dispatches SET status='PRICED', sales_invoice_id=$3, sales_invoice_no=$4, currency_code=$5, priced_at=now(), priced_by_user_id=$6
      WHERE id=$1 AND company_id=$2`,
    [d.dispatchId, companyId, invoice.id, invoice.invoiceNo, currencyCode, userId],
  );
  return { dispatchId: d.dispatchId, invoice: { id: invoice.id, invoiceNo: invoice.invoiceNo } };
}

// ───────────────────────── تسعير قص معلّق (المحاسب) ─────────────────────────

export const priceRollCutSchema = z.object({
  cutId: z.string().uuid(),
  unitPrice: z.coerce.number().positive(),
  currencyCode: z.string().min(1).default('USD'),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
  invoiceDate: z.string().min(1).optional(),
  paidAmount: z.coerce.number().nonnegative().default(0),
  cashboxId: z.string().uuid().optional().nullable(),
  notes: z.string().optional().nullable(),
});

/**
 * يسعّر قصاً معلّقاً: ينشئ فاتورة بيع مؤكَّدة للعميل المحفوظ مع القص. المتر خُصم من التوب الأصلي عند القص،
 * فسطر الفاتورة يحمل rollCutPrededucted ليتجاوز المحرك الخصم (يحسب التكلفة COGS من التوب الأصلي فقط).
 * يُرفض إن لم يكن القص PENDING (لا تسعير مزدوج).
 */
export async function priceRollCut(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rawInput: unknown,
): Promise<{ cutId: string; invoice: { id: string; invoiceNo: string } }> {
  const parsed = priceRollCutSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات التسعير غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  const d = parsed.data;

  const cutRes = await client.query<{
    id: string;
    pricing_status: string;
    customer_id: string | null;
    original_roll_id: string;
    cut_piece_roll_id: string;
    cut_length_m: string;
    notes: string | null;
    item_id: string;
    variant_id: string | null;
    warehouse_id: string;
    entry_basis: string | null;
  }>(
    `SELECT c.id, c.pricing_status, c.customer_id, c.original_roll_id, c.cut_piece_roll_id, c.cut_length_m, c.notes,
            r.item_id, r.variant_id, r.warehouse_id, r.entry_basis
       FROM fabric_roll_cuts c
       JOIN fabric_rolls r ON r.id = c.original_roll_id AND r.company_id = c.company_id
      WHERE c.id = $1 AND c.company_id = $2
      FOR UPDATE OF c`,
    [d.cutId, companyId],
  );
  if (!cutRes.rows.length) throw err('سجل القص غير موجود', 'NOT_FOUND');
  const cut = cutRes.rows[0];
  if (cut.pricing_status === 'CANCELLED') throw err('هذا القص ملغى', 'VALIDATION');
  if (cut.pricing_status !== 'PENDING') throw err('هذا القص مسعَّر مسبقاً', 'VALIDATION');
  if (!cut.customer_id) throw err('لا عميل مسجّل لهذا القص', 'VALIDATION');

  const qtyM = Number(cut.cut_length_m);
  const lineTotal = round2(qtyM * d.unitPrice);

  const invoice = await createSalesInvoice(client, companyId, userId, {
    invoiceNo: 'AUTO',
    invoiceDate: (d.invoiceDate ?? new Date().toISOString()).slice(0, 10),
    customerId: cut.customer_id,
    warehouseId: cut.warehouse_id,
    currencyCode: d.currencyCode,
    exchangeRateToUsd: d.exchangeRateToUsd,
    notes: d.notes ?? cut.notes ?? null,
    subtotal: lineTotal,
    discountTotal: 0,
    taxTotal: 0,
    totalAmount: lineTotal,
    paidAmount: d.paidAmount,
    remainingAmount: round2(Math.max(0, lineTotal - d.paidAmount)),
    paymentStatus: d.paidAmount <= 0 ? 'unpaid' : d.paidAmount >= lineTotal ? 'paid' : 'partial',
    lines: [
      {
        // لا fabricRollId: التوب الأصلي لا يُحجَز ولا يُخصم ثانيةً (المتر خُصم عند القص).
        fabricItemId: cut.item_id,
        variantId: cut.variant_id,
        warehouseId: cut.warehouse_id,
        description: 'قص توب',
        quantity: qtyM,
        unit: cut.entry_basis === 'WEIGHT' ? 'kg' : 'meter',
        ...(cut.entry_basis === 'WEIGHT' ? { commodityType: 'FABRIC' as const } : {}),
        unitPrice: d.unitPrice,
        lineDiscount: 0,
        lineTax: 0,
        lineTotal,
        metadata: {
          rollCutPrededucted: {
            cutId: cut.id,
            originalRollId: cut.original_roll_id,
            cutRollId: cut.cut_piece_roll_id,
            qtyM,
          },
        },
      },
    ],
    confirm: true,
    cashboxId: d.cashboxId ?? null,
  });

  await client.query(
    `UPDATE fabric_roll_cuts SET pricing_status='PRICED', sales_invoice_id=$3, sales_invoice_no=$4
      WHERE id=$1 AND company_id=$2`,
    [cut.id, companyId, invoice.id, invoice.invoiceNo],
  );
  return { cutId: cut.id, invoice: { id: invoice.id, invoiceNo: invoice.invoiceNo } };
}

// ───────────────────────── إلغاء قص قبل تسعيره ─────────────────────────

export const cancelRollCutSchema = z.object({
  cutId: z.string().uuid(),
  reason: z.string().trim().min(3).max(300),
});

/**
 * يلغي قصاً لم يُسعَّر بعد، بنفس قاعدة إلغاء فاتورة القص الفوري: القطعة ترجع للمخزون بباركودها وكميتها ووزنها،
 * والتوب الأصلي يبقى على طوله بعد القص. لا فاتورة ولا قيد لهذا القص فلا شيء مالياً يُعكس.
 * يُرفض إن سُعّر القص أو أُلغي أو طرأت على القطعة أي حركة بعد القص.
 */
export async function cancelRollCut(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rawInput: unknown,
  opts: { warehouseScope?: WarehouseScope } = {},
): Promise<{ cutId: string; piece: { id: string; barcode: string; quantity: number }; dispatchCancelled: boolean }> {
  const parsed = cancelRollCutSchema.safeParse(rawInput);
  if (!parsed.success) throw err('اكتب سبب الإلغاء (3 أحرف على الأقل)', 'VALIDATION');
  const { cutId, reason } = parsed.data;

  // الإرسالية تُقفل قبل قصاتها، بنفس ترتيب تسعيرها
  const head = await client.query<{ dispatch_id: string | null }>('SELECT dispatch_id FROM fabric_roll_cuts WHERE id=$1 AND company_id=$2', [cutId, companyId]);
  if (!head.rows.length) throw err('سجل القص غير موجود', 'NOT_FOUND');
  const dispatchId = head.rows[0].dispatch_id;
  if (dispatchId) await client.query('SELECT id FROM roll_cut_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [dispatchId, companyId]);
  const cut = (await client.query<{ pricing_status: string; cut_piece_roll_id: string; cut_barcode: string; cut_length_m: string }>(
    'SELECT pricing_status, cut_piece_roll_id, cut_barcode, cut_length_m FROM fabric_roll_cuts WHERE id=$1 AND company_id=$2 FOR UPDATE',
    [cutId, companyId],
  )).rows[0];
  // القطعة ترجع إلى مستودعها، فلا يلغيها إلا من يعمل عليه
  await assertRollsInScope(client, companyId, opts.warehouseScope, [cut.cut_piece_roll_id]);
  if (cut.pricing_status === 'CANCELLED') throw err('هذا القص ملغى مسبقاً', 'VALIDATION');
  if (cut.pricing_status !== 'PENDING') throw err('هذا القص مسعَّر: ألغِ فاتورته بدلاً منه', 'VALIDATION');

  const safe = await checkCutPieceSafeToRestoreOnVoid(client, companyId, { cutPieceRollId: cut.cut_piece_roll_id, cutBarcode: cut.cut_barcode }, cutId, 'ROLL_CUT');
  if (!safe.ok) throw err(`لا يمكن إلغاء القص ${safe.barcode}: ${safe.reason}`, 'VALIDATION');
  const { piece } = safe;

  const quantity = Math.round(Number(cut.cut_length_m) * 1000) / 1000;
  const byWeight = piece.entry_basis === 'WEIGHT';
  const actualWeight = byWeight ? quantity : piece.actual_weight_kg != null ? Number(piece.actual_weight_kg) : null;
  const calcWeight = piece.calculated_weight_kg == null ? null : byWeight ? quantity : Number(piece.calculated_weight_kg);
  await client.query(
    `UPDATE fabric_rolls SET length_m=$3, status='AVAILABLE', actual_weight_kg=$4, calculated_weight_kg=$5, updated_at=now()
      WHERE id=$1 AND company_id=$2`,
    [piece.id, companyId, quantity, actualWeight, calcWeight],
  );
  await client.query(
    `INSERT INTO inventory_movements
       (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, weight_delta_kg,
        reference_type, reference_id, reference_no, notes, created_by_user_id)
     VALUES ($1,$2,'RETURN',$3,'AVAILABLE',$4,$5,'ROLL_CUT_CANCEL',$6,$7,$8,$9)`,
    [companyId, piece.id, piece.status, quantity, (actualWeight || calcWeight) || null, cutId, piece.barcode, `إلغاء قص قبل تسعيره — ${reason}`, userId],
  );
  await client.query(
    `UPDATE fabric_roll_cuts SET pricing_status='CANCELLED', cancel_reason=$3, cancelled_at=now(), cancelled_by_user_id=$4
      WHERE id=$1 AND company_id=$2`,
    [cutId, companyId, reason, userId],
  );
  // آخر قصة في الإرسالية: لا يبقى فيها ما يُسعَّر
  const closed = dispatchId
    ? await client.query(
      `UPDATE roll_cut_dispatches d SET status='CANCELLED'
        WHERE d.id=$1 AND d.company_id=$2 AND d.status='UNPRICED'
          AND NOT EXISTS (SELECT 1 FROM fabric_roll_cuts rc WHERE rc.dispatch_id=d.id AND rc.company_id=d.company_id AND rc.pricing_status <> 'CANCELLED')`,
      [dispatchId, companyId],
    )
    : null;
  return { cutId, piece: { id: piece.id, barcode: piece.barcode, quantity }, dispatchCancelled: Boolean(closed?.rowCount) };
}

export type RollCutLogRow = {
  id: string;
  pricing_status: 'PENDING' | 'PRICED' | 'CANCELLED';
  cancel_reason: string | null;
  sales_invoice_id: string | null;
  sales_invoice_no: string | null;
  invoice_status: string | null;
  original_roll_id: string;
  cut_piece_roll_id: string;
  cut_piece_status: string | null;
  cut_piece_length_m: string | null;
  returned_qty: number;
  piece_lifecycle_status: 'PENDING' | 'SOLD' | 'PARTIALLY_RETURNED' | 'FULLY_RETURNED' | 'VOIDED' | 'VOIDED_INVOICE' | 'CANCELLED';
  original_barcode: string;
  cut_barcode: string;
  cut_length_m: string;
  original_length_before_m: string;
  original_length_after_m: string;
  customer_name: string | null;
  item_name: string | null;
  dispatch_id: string | null;
  dispatch_no: string | null;
  entry_basis: string | null;
  unit: 'kg' | 'meter';
  created_at: string;
};

export async function listRollCuts(
  client: PoolClient,
  companyId: string,
  opts: { search?: string; limit?: number; pendingOnly?: boolean } = {},
): Promise<RollCutLogRow[]> {
  const params: unknown[] = [companyId];
  let where = 'rc.company_id = $1';
  if (opts.pendingOnly) where += ` AND rc.pricing_status = 'PENDING'`;
  if (opts.search?.trim()) {
    params.push(`%${opts.search.trim()}%`);
    where += ` AND (COALESCE(rc.sales_invoice_no,'') ILIKE $${params.length} OR rc.original_barcode ILIKE $${params.length} OR rc.cut_barcode ILIKE $${params.length})`;
  }
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  const res = await client.query<Omit<RollCutLogRow, 'returned_qty' | 'piece_lifecycle_status'> & { returned_qty: string }>(
    `SELECT rc.id, rc.pricing_status, rc.cancel_reason, rc.sales_invoice_id, rc.sales_invoice_no,
            si.document_status AS invoice_status,
            rc.original_roll_id, rc.cut_piece_roll_id,
            cp.status AS cut_piece_status,
            cp.length_m::text AS cut_piece_length_m,
            COALESCE((
              SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END)
                FROM return_invoice_lines ril
                JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
               WHERE ril.company_id = rc.company_id
                 AND ri.status = 'CONFIRMED'
                 AND rc.sales_invoice_id IS NOT NULL
                 AND ri.original_sales_invoice_id = rc.sales_invoice_id
                 AND ril.fabric_roll_id = rc.cut_piece_roll_id
            ), 0)::numeric::text AS returned_qty,
            rc.original_barcode, rc.cut_barcode,
            rc.cut_length_m, rc.original_length_before_m, rc.original_length_after_m,
            c.name AS customer_name, fi.name AS item_name, rc.dispatch_id, d.dispatch_no,
            COALESCE(fr.entry_basis, 'LENGTH') AS entry_basis,
            CASE WHEN fr.entry_basis = 'WEIGHT' THEN 'kg' ELSE 'meter' END AS unit,
            rc.created_at
       FROM fabric_roll_cuts rc
       LEFT JOIN sales_invoices si ON si.id = rc.sales_invoice_id AND si.company_id = rc.company_id
       LEFT JOIN roll_cut_dispatches d ON d.id = rc.dispatch_id AND d.company_id = rc.company_id
       LEFT JOIN customers c ON c.id = rc.customer_id AND c.company_id = rc.company_id
       LEFT JOIN fabric_rolls fr ON fr.id = rc.original_roll_id AND fr.company_id = rc.company_id
       LEFT JOIN fabric_rolls cp ON cp.id = rc.cut_piece_roll_id AND cp.company_id = rc.company_id
       LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = rc.company_id
      WHERE ${where}
      ORDER BY (rc.pricing_status = 'PENDING') DESC, rc.created_at DESC
      LIMIT ${limit}`,
    params,
  );
  return res.rows.map((r) => {
    const retQty = Math.round(Number(r.returned_qty || 0) * 1000) / 1000;
    const cutLen = Number(r.cut_length_m || 0);
    const pieceInStock = r.cut_piece_status === 'AVAILABLE' && Number(r.cut_piece_length_m || 0) > 1e-4;
    const lifecycle: RollCutLogRow['piece_lifecycle_status'] =
      r.pricing_status === 'CANCELLED'
        ? 'CANCELLED'
        : r.invoice_status === 'VOIDED'
        ? (pieceInStock ? 'VOIDED' : 'VOIDED_INVOICE')
        : retQty >= cutLen - 1e-4 && cutLen > 1e-4
          ? 'FULLY_RETURNED'
          : retQty > 1e-4
            ? 'PARTIALLY_RETURNED'
            : r.pricing_status === 'PENDING'
              ? 'PENDING'
              : 'SOLD';
    return {
      ...r,
      returned_qty: retQty,
      piece_lifecycle_status: lifecycle,
    };
  });
}
