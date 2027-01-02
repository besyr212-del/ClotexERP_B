import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertNoQualityHold } from './externalJobQualityHold.js';
import { generateBarcode } from '../utils/rollHelpers.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';
import { insertAuditLog } from './auditLogService.js';

/**
 * القص المخزني (دون بيع): يقسّم التوب إلى توبين أو أكثر داخل المخزون. لا فاتورة ولا عميل ولا إيراد ولا ذمم ولا صندوق.
 * - المتبقي يبقى على باركود التوب الأصلي، وكل قطعة مكتوبة توب جديد بباركود مستقل (توليد آمن ومحجوز)، كما في قص البيع.
 *   إن استُهلك التوب كله بلا متبقٍ فأول قطعة مكتوبة تبقى على الأصل.
 * - مجموع الأطوال والأوزان ثابت؛ التكلفة بالمتر تُنسخ فتبقى قيمة المخزون كما هي.
 * - توب محجوز لا يُقصّ تلقائياً ولا يُحرَّر حجزه (يُرفض برسالة تشرح السبب).
 */

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 0.0005;
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });

export const stockCutSchema = z.object({
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  reason: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  /** مفتاح عدم التكرار: إعادة المحاولة أو الضغط المكرر بنفس المفتاح تعيد الإرسالية نفسها دون تنفيذ ثانٍ. */
  requestKey: z.string().trim().min(8).max(80).optional().nullable(),
  cuts: z.array(z.object({
    rollId: z.string().uuid(),
    /** أطوال القطع الناتجة بالمتر؛ ما نقص عن الطول الأصلي يبقى تلقائياً على باركود الأصل (المتبقي). */
    pieces: z.array(z.coerce.number().positive().max(100000)).min(1).max(20),
  }).strict()).min(1).max(50),
}).strict();

export type StockCutLineView = {
  originalRollId: string; originalBarcode: string; lengthBeforeM: number; weightBeforeKg: number | null;
  pieceRollId: string; pieceBarcode: string; seq: number; isOriginal: boolean; lengthAfterM: number; weightAfterKg: number | null; unit: 'meter' | 'kg'; itemName: string | null; itemCode: string | null; colorName: string | null
};

export type RollRow = {
  id: string; barcode: string; item_id: string; color_id: string | null; variant_id: string | null; supplier_id: string | null;
  warehouse_id: string; location_id: string | null; length_m: string; width_cm: string | null; gsm: string | null;
  calculated_weight_kg: string | null; actual_weight_kg: string | null; unit_cost: string | null; currency_code: string | null;
  batch_no: string | null; container_no: string | null; purchase_invoice_no: string | null; supplier_roll_ref: string | null;
  status: string; lot_no: string | null; entry_basis: string; purchase_invoice_id: string | null; purchase_invoice_line_id: string | null;
  intake_operation_id: string | null; import_batch_id: string | null; opening_balance_id: string | null; notes: string | null;
};

/** ينشئ توباً فرعياً مطابق الأصل (نفس الخامة/اللون/اللوط/المستودع/التكلفة/المصدر) بباركود جديد محجوز، مربوطاً بالأصل. */
export async function insertChildRoll(
  client: PoolClient, companyId: string, userId: string | null, roll: RollRow,
  p: { length: number; wActual: number | null; wCalc: number | null; note: string; hold?: string | null; disposition?: string | null },
): Promise<{ id: string; barcode: string }> {
  const barcode = await generateBarcode(client, companyId);
  const childBasis = roll.entry_basis === 'WEIGHT' ? 'WEIGHT' : 'LENGTH';
  const ins = (await client.query<{ id: string }>(
    `INSERT INTO fabric_rolls (company_id, barcode, item_id, color_id, variant_id, supplier_id, warehouse_id, location_id, length_m, width_cm, gsm,
        calculated_weight_kg, actual_weight_kg, unit_cost, currency_code, batch_no, container_no, purchase_invoice_no, supplier_roll_ref, status, notes,
        created_by_user_id, lot_no, entry_basis, purchase_invoice_id, purchase_invoice_line_id, intake_operation_id, import_batch_id, opening_balance_id, cut_from_roll_id,
        inspection_hold_ref, inspection_hold_at, inspection_disposition)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'AVAILABLE',$20,$21,$22,$31,$23,$24,$25,$26,$27,$28,$29,CASE WHEN $29::text IS NULL THEN NULL ELSE now() END,$30) RETURNING id`,
    [companyId, barcode, roll.item_id, roll.color_id, roll.variant_id, roll.supplier_id, roll.warehouse_id, roll.location_id, p.length, roll.width_cm, roll.gsm,
      p.wCalc, p.wActual, roll.unit_cost, roll.currency_code, roll.batch_no, roll.container_no, roll.purchase_invoice_no, roll.supplier_roll_ref,
      p.note, userId, roll.lot_no, roll.purchase_invoice_id, roll.purchase_invoice_line_id, roll.intake_operation_id, roll.import_batch_id, roll.opening_balance_id, roll.id,
      p.hold ?? null, p.disposition ?? null, childBasis])).rows[0];
  return { id: ins.id, barcode };
}

/** يوزّع وزناً على أطوال قطع بالتناسب مع آخر قطعة تأخذ الباقي فيبقى المجموع مطابقاً تماماً. */
export function splitProportional(total: number | null, lengths: number[]): Array<number | null> {
  if (total === null || !Number.isFinite(total)) return lengths.map(() => null);
  const sumLen = lengths.reduce((a, b) => a + b, 0);
  const out: number[] = [];
  let used = 0;
  lengths.forEach((l, i) => {
    if (i === lengths.length - 1) out.push(round3(total - used));
    else { const w = round3((total * l) / sumLen); out.push(w); used += w; }
  });
  return out;
}

/** يحسب القطع النهائية لتوب، وأولها ما يبقى على التوب الأصلي: المتبقي إن وُجد، وإلا أول قطعة مدخلة. دالة صِرفة قابلة للاختبار. */
export function planPieces(lengthM: number, pieces: number[]): number[] {
  const sum = round3(pieces.reduce((a, b) => a + b, 0));
  if (sum > lengthM + EPS) throw err(`مجموع أطوال القطع (${sum}) أكبر من طول التوب (${lengthM})`);
  const rest = round3(lengthM - sum);
  const out = rest > EPS ? [rest, ...pieces] : [...pieces];
  if (out.length < 2) throw err('القص يجب أن ينتج قطعتين على الأقل (القطعة الوحيدة تساوي طول التوب كاملاً)');
  return out.map(round3);
}

export async function createStockCut(
  client: PoolClient, companyId: string, userId: string | null, raw: unknown,
  opts: { warehouseScope?: string[] | null } = {},
): Promise<{ dispatchId: string; dispatchNo: string; duplicate: boolean; lines: StockCutLineView[] }> {
  const parsed = stockCutSchema.safeParse(raw);
  if (!parsed.success) throw Object.assign(new Error('بيانات القص المخزني غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  const d = parsed.data;
  const movementDate = d.movementDate || todayYmd();
  if (movementDate > todayYmd()) throw err('تاريخ الحركة لا يكون في المستقبل');
  if (new Set(d.cuts.map((c) => c.rollId)).size !== d.cuts.length) throw err('التوب مكرر ضمن الإرسالية');

  if (d.requestKey) {
    const ex = (await client.query<{ id: string; dispatch_no: string }>('SELECT id, dispatch_no FROM stock_cut_dispatches WHERE company_id=$1 AND request_key=$2', [companyId, d.requestKey])).rows[0];
    if (ex) return { dispatchId: ex.id, dispatchNo: ex.dispatch_no, duplicate: true, lines: await loadStockCutLines(client, companyId, ex.id) };
  }

  const dispatchNo = await generateSequentialDocumentNo(client, companyId, 'STOCK_CUT');
  const disp = (await client.query<{ id: string }>(
    `INSERT INTO stock_cut_dispatches (company_id, dispatch_no, movement_date, reason, notes, request_key, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [companyId, dispatchNo, movementDate, d.reason ?? null, d.notes ?? null, d.requestKey ?? null, userId])).rows[0];

  for (const [ci, cut] of d.cuts.entries()) {
    const roll = (await client.query<RollRow>(
      `SELECT id, barcode, item_id, color_id, variant_id, supplier_id, warehouse_id, location_id, length_m, width_cm, gsm, calculated_weight_kg, actual_weight_kg,
              unit_cost, currency_code, batch_no, container_no, purchase_invoice_no, supplier_roll_ref, status, lot_no, entry_basis, purchase_invoice_id,
              purchase_invoice_line_id, intake_operation_id, import_batch_id, opening_balance_id, notes
         FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`, [cut.rollId, companyId])).rows[0];
    const tag = `التوب رقم ${ci + 1}`;
    if (!roll) throw err(`${tag}: غير موجود`, 'NOT_FOUND');
    const label = `التوب ${roll.barcode}`;
    if (opts.warehouseScope && !opts.warehouseScope.includes(String(roll.warehouse_id).toLowerCase())) throw err(`${label}: هذا المستودع غير مخصّص لحسابك`);
    const isWeightRoll = roll.entry_basis === 'WEIGHT';
    const unitLabel = isWeightRoll ? 'كغ' : 'م';
    if (roll.status === 'RESERVED') throw err(`${label}: محجوز — راجع ارتباطات الحجز أولاً؛ لا يُقصّ ولا يُحرَّر حجزه تلقائياً`, 'INVALID_STOCK');
    if (roll.status !== 'AVAILABLE') throw err(`${label}: حالته ${roll.status} وليس متاحاً للقص`, 'INVALID_STOCK');
    await assertNoQualityHold(client, companyId, roll.id);
    const len = round3(Number(isWeightRoll ? (Number(roll.actual_weight_kg) || Number(roll.length_m)) : roll.length_m));
    if (!(len > EPS)) throw err(`${label}: لا يوجد رصيد ${unitLabel}`);
    let plan: number[];
    try { plan = planPieces(len, cut.pieces); } catch (e) { throw err(`${label}: ${(e as Error).message}`); }

    const actual = isWeightRoll ? len : (roll.actual_weight_kg === null ? null : Number(roll.actual_weight_kg));
    const calc = roll.calculated_weight_kg === null ? null : Number(roll.calculated_weight_kg);
    const wActual = splitProportional(actual, plan), wCalc = splitProportional(calc, plan);
    const wView = (i: number) => wActual[i] ?? wCalc[i] ?? null;

    // plan[0] = ما يبقى على التوب الأصلي بباركوده (يتقلّص طوله ووزنه)
    await client.query(
      `UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, updated_at=now() WHERE id=$1 AND company_id=$2`,
      [roll.id, companyId, plan[0], wActual[0], wCalc[0]]);
    await client.query(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id)
       VALUES ($1,$2,'CUT','AVAILABLE','AVAILABLE',$3,$4,'STOCK_CUT',$5,$6,$7,$8)`,
      [companyId, roll.id, round3(plan[0] - len), isWeightRoll ? round3(plan[0] - len) : null, disp.id, dispatchNo, `قص مخزني ${dispatchNo}: ${len} ${unitLabel} ← ${plan[0]} ${unitLabel} (${plan.length} قطع)${d.reason ? ` — ${d.reason}` : ''}`, userId]);
    await client.query(
      `INSERT INTO stock_cut_lines (dispatch_id, company_id, original_roll_id, original_barcode, length_before_m, weight_before_kg, piece_roll_id, piece_barcode, piece_seq, is_original, length_after_m, weight_after_kg)
       VALUES ($1,$2,$3,$4,$5,$6,$3,$4,1,true,$7,$8)`, [disp.id, companyId, roll.id, roll.barcode, len, actual ?? calc, plan[0], wView(0)]);

    for (let i = 1; i < plan.length; i++) {
      const child = await insertChildRoll(client, companyId, userId, roll, {
        length: plan[i], wActual: wActual[i], wCalc: wCalc[i], note: `قطعة من قص مخزني ${dispatchNo} للتوب ${roll.barcode}`,
      });
      const barcode = child.barcode;
      const ins = { id: child.id };
      await client.query(
        `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id)
         VALUES ($1,$2,'CUT',NULL,'AVAILABLE',$3,$4,'STOCK_CUT',$5,$6,$7,$8)`,
        [companyId, ins.id, plan[i], isWeightRoll ? plan[i] : null, disp.id, dispatchNo, `قطعة ${i + 1} من قص مخزني للتوب ${roll.barcode} بكمية ${plan[i]} ${unitLabel}`, userId]);
      await client.query(
        `INSERT INTO stock_cut_lines (dispatch_id, company_id, original_roll_id, original_barcode, length_before_m, weight_before_kg, piece_roll_id, piece_barcode, piece_seq, is_original, length_after_m, weight_after_kg)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11)`, [disp.id, companyId, roll.id, roll.barcode, len, actual ?? calc, ins.id, barcode, i + 1, plan[i], wView(i)]);
    }
  }

  const lines = await loadStockCutLines(client, companyId, disp.id);
  await insertAuditLog(client, {
    companyId, userId, action: 'STOCK_CUT_CREATED', entityType: 'stock_cut', entityId: disp.id,
    details: { dispatchNo, reason: d.reason ?? null, movementDate, rolls: d.cuts.length, piecesTotal: lines.length },
  });
  return { dispatchId: disp.id, dispatchNo, duplicate: false, lines };
}

export async function loadStockCutLines(db: Pick<PoolClient, 'query'>, companyId: string, dispatchId: string): Promise<StockCutLineView[]> {
  const r = await db.query(
    `SELECT l.original_roll_id, l.original_barcode, l.length_before_m::float AS lb, l.weight_before_kg::float AS wb, l.piece_roll_id, l.piece_barcode, l.piece_seq, l.is_original,
            l.length_after_m::float AS la, l.weight_after_kg::float AS wa, fr.entry_basis, fi.name AS item_name, fi.internal_code AS item_code, fc.name_ar AS color_name
       FROM stock_cut_lines l LEFT JOIN fabric_rolls fr ON fr.id=l.original_roll_id LEFT JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      WHERE l.dispatch_id=$1 AND l.company_id=$2 ORDER BY l.original_barcode, l.piece_seq`, [dispatchId, companyId]);
  return r.rows.map((x) => ({ originalRollId: x.original_roll_id, originalBarcode: x.original_barcode, lengthBeforeM: x.lb, weightBeforeKg: x.wb, pieceRollId: x.piece_roll_id, pieceBarcode: x.piece_barcode, seq: x.piece_seq, isOriginal: x.is_original, lengthAfterM: x.la, weightAfterKg: x.wa,
    unit: x.entry_basis === 'WEIGHT' ? 'kg' : 'meter', itemName: x.item_name, itemCode: x.item_code, colorName: x.color_name }));
}

export async function getStockCut(db: Pick<PoolClient, 'query'>, companyId: string, id: string) {
  const h = (await db.query(
    `SELECT d.id, d.dispatch_no, d.movement_date::text AS movement_date, d.reason, d.notes, d.status, d.created_at, d.created_by_user_id,
            COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS created_by_name
       FROM stock_cut_dispatches d LEFT JOIN users u ON u.id=d.created_by_user_id WHERE d.id=$1 AND d.company_id=$2`, [id, companyId])).rows[0];
  if (!h) throw err('إرسالية القص غير موجودة', 'NOT_FOUND');
  const lines = await loadStockCutLines(db, companyId, id);
  const rolls = new Map(lines.map((l) => [l.originalRollId, l]));
  // توب الوزن يُخزَّن كيلوه في عمود الطول: يُجمع منفصلاً عن الأمتار
  const before = (unit: StockCutLineView['unit']) => round3([...rolls.values()].reduce((a, l) => a + (l.unit === unit ? l.lengthBeforeM : 0), 0));
  const after = (unit: StockCutLineView['unit']) => round3(lines.reduce((a, l) => a + (l.unit === unit ? l.lengthAfterM : 0), 0));
  return { ...h, lines, totals: { originalRolls: rolls.size, resultRolls: lines.length, lengthBeforeM: before('meter'), lengthAfterM: after('meter'), kgBefore: before('kg'), kgAfter: after('kg') } };
}

export async function listStockCuts(db: Pick<PoolClient, 'query'>, companyId: string, opts: { search?: string; limit?: number } = {}) {
  const s = (opts.search ?? '').trim();
  const r = await db.query(
    `SELECT d.id, d.dispatch_no, d.movement_date::text AS movement_date, d.reason, d.status, d.created_at,
            COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS created_by_name,
            (SELECT count(DISTINCT original_roll_id) FROM stock_cut_lines l WHERE l.dispatch_id=d.id)::int AS original_rolls,
            (SELECT count(*) FROM stock_cut_lines l WHERE l.dispatch_id=d.id)::int AS result_rolls
       FROM stock_cut_dispatches d LEFT JOIN users u ON u.id=d.created_by_user_id
      WHERE d.company_id=$1 AND ($2='' OR d.dispatch_no ILIKE '%'||$2||'%'
            OR EXISTS (SELECT 1 FROM stock_cut_lines l WHERE l.dispatch_id=d.id AND (l.original_barcode ILIKE '%'||$2||'%' OR l.piece_barcode ILIKE '%'||$2||'%')))
      ORDER BY d.created_at DESC LIMIT $3`, [companyId, s, Math.min(opts.limit ?? 100, 500)]);
  return r.rows;
}

const editSchema = z.object({
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reason: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  changeReason: z.string().trim().min(3).max(500),
}).strict();

/** تعديل بيانات الإرسالية الوصفية (تاريخ الحركة/السبب/الملاحظات) — لا يمسّ المخزون؛ يُسجَّل بقيم قبل/بعد. */
export async function editStockCut(client: PoolClient, companyId: string, userId: string | null, id: string, raw: unknown, opts: { canChangeDate: boolean }) {
  const d = editSchema.parse(raw);
  const cur = (await client.query('SELECT dispatch_no, movement_date::text AS movement_date, reason, notes, status FROM stock_cut_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
  if (!cur) throw err('إرسالية القص غير موجودة', 'NOT_FOUND');
  if (cur.status === 'VOID') throw err('الإرسالية ملغاة', 'INVALID_STATE');
  const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
  if (d.movementDate !== undefined && d.movementDate !== cur.movement_date) {
    if (!opts.canChangeDate) throw err('لا تملك صلاحية تعديل تاريخ الحركة');
    if (d.movementDate > todayYmd()) throw err('تاريخ الحركة لا يكون في المستقبل');
    before.movementDate = cur.movement_date; after.movementDate = d.movementDate;
  }
  if (d.reason !== undefined && (d.reason ?? null) !== (cur.reason ?? null)) { before.cutReason = cur.reason; after.cutReason = d.reason; }
  if (d.notes !== undefined && (d.notes ?? null) !== (cur.notes ?? null)) { before.notes = cur.notes; after.notes = d.notes; }
  if (!Object.keys(after).length) throw err('لا توجد تغييرات');
  await client.query(
    `UPDATE stock_cut_dispatches SET movement_date=COALESCE($3::date, movement_date), reason=CASE WHEN $4::boolean THEN $5 ELSE reason END, notes=CASE WHEN $6::boolean THEN $7 ELSE notes END, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [id, companyId, after.movementDate ?? null, 'cutReason' in after, d.reason ?? null, 'notes' in after, d.notes ?? null]);
  await insertAuditLog(client, { companyId, userId, action: 'STOCK_CUT_EDITED', entityType: 'stock_cut', entityId: id, details: { dispatchNo: cur.dispatch_no, reason: d.changeReason, before, after } });
  return { changed: Object.keys(after).length };
}

/**
 * إلغاء القص المخزني (عكس): مسموح فقط إن بقيت كل القطع متاحة وبلا أي حركة لاحقة (بيع/حجز/نقل/فحص/قص آخر).
 * يُعيد الطول والوزن للتوب الأصلي ويُعطّل التوبات الناتجة (تبقى باركوداتها محجوزة للتاريخ).
 */
export async function voidStockCut(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string) {
  if (reason.trim().length < 3) throw err('سبب الإلغاء مطلوب');
  const h = (await client.query('SELECT dispatch_no, status FROM stock_cut_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
  if (!h) throw err('إرسالية القص غير موجودة', 'NOT_FOUND');
  if (h.status === 'VOID') throw err('الإرسالية ملغاة مسبقاً', 'INVALID_STATE');
  const lines = (await client.query('SELECT * FROM stock_cut_lines WHERE dispatch_id=$1 AND company_id=$2 ORDER BY original_barcode, piece_seq', [id, companyId])).rows;
  const ids = [...new Set(lines.map((l) => l.piece_roll_id as string))];
  const rolls = (await client.query('SELECT id, barcode, status, length_m::float AS len, calculated_weight_kg::float AS calc, inspection_hold_ref FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE', [companyId, ids])).rows;
  for (const l of lines) {
    const r = rolls.find((x) => x.id === l.piece_roll_id);
    if (!r || r.status !== 'AVAILABLE' || r.inspection_hold_ref || Math.abs(r.len - Number(l.length_after_m)) > EPS) throw err(`لا يمكن الإلغاء: التوب ${l.piece_barcode} تغيّر بعد القص (بيع/حجز/نقل/فحص) — عالج الارتباطات أولاً`, 'INVALID_STATE');
    // النقل المباشر بلا reference_type، فلا يلتقطه شرط NOT وحده (C-116)
    const later = await client.query(`SELECT 1 FROM inventory_movements WHERE roll_id=$1 AND company_id=$2 AND (movement_type='TRANSFER_OUT' OR NOT (reference_type='STOCK_CUT' AND reference_id=$3)) AND created_at > (SELECT created_at FROM stock_cut_dispatches WHERE id=$3) LIMIT 1`, [l.piece_roll_id, companyId, id]);
    if (later.rows.length) throw err(`لا يمكن الإلغاء: على التوب ${l.piece_barcode} حركات لاحقة للقص`, 'INVALID_STATE');
  }
  /** الوزن المحسوب قبل القص = مجموع ما وُزّع منه على القطع (الأسطر تحفظ الوزن الفعلي وحده إن وُجد). */
  const calcBefore = (originalRollId: string) => {
    const parts = lines.filter((l) => l.original_roll_id === originalRollId).map((l) => rolls.find((r) => r.id === l.piece_roll_id)?.calc ?? null);
    return parts.some((x) => x === null) ? null : round3(parts.reduce((a: number, x) => a + Number(x), 0));
  };
  for (const l of lines) {
    if (l.is_original) {
      await client.query('UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=CASE WHEN actual_weight_kg IS NULL THEN NULL ELSE $4::numeric END, calculated_weight_kg=$5, updated_at=now() WHERE id=$1 AND company_id=$2',
        [l.original_roll_id, companyId, l.length_before_m, l.weight_before_kg, calcBefore(l.original_roll_id)]);
      await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
        VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE',$3,'STOCK_CUT',$4,$5,$6,$7)`, [companyId, l.original_roll_id, round3(Number(l.length_before_m) - Number(l.length_after_m)), id, h.dispatch_no, `إلغاء القص المخزني ${h.dispatch_no}: عودة الطول الأصلي. السبب: ${reason}`, userId]);
    } else {
      await client.query(`UPDATE fabric_rolls SET length_m=0, status='INACTIVE', notes=COALESCE(notes,'') || $3, updated_at=now() WHERE id=$1 AND company_id=$2`, [l.piece_roll_id, companyId, ` — أُلغي بإلغاء القص ${h.dispatch_no}`]);
      await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
        VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','INACTIVE',$3,'STOCK_CUT',$4,$5,$6,$7)`, [companyId, l.piece_roll_id, -Number(l.length_after_m), id, h.dispatch_no, `إلغاء القص المخزني ${h.dispatch_no}. السبب: ${reason}`, userId]);
    }
  }
  await client.query(`UPDATE stock_cut_dispatches SET status='VOID', updated_at=now() WHERE id=$1`, [id]);
  await insertAuditLog(client, { companyId, userId, action: 'STOCK_CUT_VOIDED', entityType: 'stock_cut', entityId: id, details: { dispatchNo: h.dispatch_no, reason } });
}
